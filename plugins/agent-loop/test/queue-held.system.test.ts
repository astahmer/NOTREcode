import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import type { Page, WebSocketRoute } from '@playwright/test'
import {
  closeStatus,
  fill,
  liveTimeout,
  openSession,
  openStatus,
  platform,
  press,
  seeGone,
  seeText,
  seeVisible,
  type Viewport,
} from '@notrecode/web-plugin/testing'

/**
 * The queue behind a failed turn on the real app: a message waits while the turn works, the turn fails on its account's
 * limit, and the queue's one row says that the queue waits and why, with Send now beside it, without a press to open it.
 * Nothing goes out until the person presses it, and the row offers no pause. On a phone the reason is cut before Send now
 * is, and Send now takes a thumb over 44 px.
 *
 * The scripted limit names no refill, so the page is then handed the same thread with one: the turn waits for it in place of
 * the failed one, and both the turn's line and the queue's say that it goes on by itself. That a real wait carries the time,
 * and that an open page follows it, is `plugins/agent-runtimes/test/quota-resume.system.test.ts`.
 *
 * Screenshots under `plugins/agent-loop/artifacts/queue-held/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify(
  viewports.flatMap(viewport => [
    { match: `Write on ${viewport.name}`, toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] },
    { match: `Write on ${viewport.name}`, fail: 'quota' },
    // A `match` reads the thread's first message, on its later turns too.
    { match: `Write on ${viewport.name}`, text: ['Sent after the limit.'] },
  ]),
)

interface Refill {
  at: number | null
}

/** The failed turn's last word, told as the turn that waits for the refill (agent-runtimes `quotaWaitSpec`). */
const waitingUntil = (at: number) =>
  JSON.stringify({
    state: 'waiting',
    reason: null,
    pendingApproval: null,
    pendingWait: {
      key: 'quota-reset:1',
      kind: 'timer',
      until: at,
      event: null,
      reason: {
        label: 'Quota spent',
        detail: 'Every claude-code account this turn could use is spent.',
        hint: 'It runs on its own at that reset. To run it sooner, switch the account.',
        attempt: null,
        attempts: null,
        retryNow: null,
      },
    },
  }).slice(1, -1)

const failedTurn = /"state":"failed","reason":"(?:[^"\\]|\\.)*","pendingApproval":null(?:,"pendingWait":null)?/gu

/** The height and width around a control's middle that answer a press: a button can be drawn smaller than a thumb needs. */
const reachOf = (page: Page, selector: string, clickable: string) =>
  Effect.promise(() =>
    page.locator(selector).evaluate((node, owner) => {
      const at = node.getBoundingClientRect()
      const x = at.left + at.width / 2
      const y = at.top + at.height / 2
      const steps = Array.from({ length: 60 }, (_, step) => step - 30)
      const answers = (left: number, top: number) => (document.elementFromPoint(left, top)?.closest(owner) ?? null) !== null

      return { height: steps.filter(step => answers(x, y + step)).length, width: steps.filter(step => answers(x + step, y)).length }
    }, clickable),
  )

/** Send now and the arrow beside it each answer a thumb: 44 px, one less for where a pixel falls. */
const thumbReaches = (page: Page) =>
  Effect.gen(function* () {
    const send = yield* reachOf(page, '[data-queue-action="send-paused"]', '[data-queue-action="send-paused"]')
    const arrow = yield* reachOf(page, '[data-part="queue-header"] [aria-hidden="true"]', '[data-part="queue-header"]')
    yield* Effect.logInfo(`reach: Send now ${send.width} x ${send.height}, arrow ${arrow.width} x ${arrow.height}`)
    assert.isAtLeast(send.height, 43, 'a thumb reaches Send now')
    assert.isAtLeast(send.width, 43, 'a thumb reaches Send now across')
    assert.isAtLeast(arrow.height, 43, 'a thumb reaches the arrow')
    assert.isAtLeast(arrow.width, 43, 'a thumb reaches the arrow across')
  })

/** Hands the page a queue hold that ends at `refill.at` and the turn that waits for it, once that is set. */
const nameRefill = (page: Page, refill: Refill) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      (ws: WebSocketRoute) => {
        const server = ws.connectToServer()
        if (ws.protocols().includes('vite-hmr')) return
        ws.onMessage(message => server.send(message))
        server.onMessage(message =>
          ws.send(
            refill.at === null
              ? message
              : String(message)
                  .replaceAll('"continuesAt":null,"sendWaitsUntil":null', `"continuesAt":${refill.at},"sendWaitsUntil":${refill.at}`)
                  .replaceAll(failedTurn, waitingUntil(refill.at)),
          ),
        )
      },
    ),
  )

/** Whether the queue's one-line reason loses words to its box. */
const holdCut = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-part="queue-hold"]').evaluate(node => node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1),
  )

describe('web: the queue says why it waits after a failed turn', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'holds the waiting message after a spent limit, names the reason, and Send now sends it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const { open, paths, pageErrors } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'queue-held'), { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const refill: Refill = { at: null }
            yield* nameRefill(page, refill)
            yield* Effect.promise(() => page.reload())
            yield* seeVisible(page, '#message-draft', 30_000)
            yield* fill(page, '#message-draft', `Write on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'Demo write')
            yield* fill(page, '#message-draft', `Then this on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* openStatus(page, '', '[data-part="queue-header"]')
            const header = page.locator('[data-part="queue-header"]')
            yield* seeText(page, '[data-part="queue-next"]', `Then this on ${viewport.name}`)
            assert.strictEqual(yield* Effect.promise(() => header.getAttribute('aria-expanded')), 'false', 'only a press opens the queue')
            yield* paths.shoot(page, `queue-held/${viewport.name}-00-waiting.png`)
            // A phone draws Status as a sheet over the message box and the request.
            if (viewport.touch === true) yield* closeStatus(page)

            yield* Effect.promise(() => page.locator('#approval #approve').first().click())
            yield* seeVisible(page, '#run-failure', 30_000)
            yield* seeText(page, '#run-hint', 'Switch the account, or press Add fallback in the model picker')
            yield* openStatus(page, '', '[data-part="queue-header"]')
            const line = page.locator('[data-part="queue-hold"]')
            // On a phone the way out takes the place of the words beside it.
            if (viewport.touch !== true) yield* seeText(page, '[data-part="queue-state"]', 'On hold')
            yield* seeText(page, '[data-part="queue-hold"]', 'switch account')
            // The words as drawn: the ones a phone leaves out stay in the page.
            assert.strictEqual(
              yield* Effect.promise(() => line.innerText()),
              viewport.touch === true ? 'limit · switch account' : 'limit reached · switch account',
            )
            assert.isFalse(yield* holdCut(page), 'the whole line reads, on a phone too')
            const lines = yield* Effect.promise(() =>
              line.evaluate(node => {
                const range = document.createRange()
                range.selectNodeContents(node)

                return new Set(Array.from(range.getClientRects(), rect => Math.round(rect.top))).size
              }),
            )
            assert.strictEqual(lines, 1, 'the way out reads on one line')
            yield* seeGone(page, '[data-part="queue-send-waits"]')
            yield* seeGone(page, '[data-queue-action="pause"]')
            const send = page.locator('[data-queue-action="send-paused"]')
            const box = yield* Effect.promise(() => send.boundingBox())
            assert.isNotNull(box, 'Send now is on the row')
            assert.isAtMost(box.x + box.width, viewport.width, 'the reason leaves Send now on the screen')
            const words = yield* Effect.promise(() =>
              send.evaluate(node => {
                const range = document.createRange()
                range.selectNodeContents(node)

                return range.getBoundingClientRect().width
              }),
            )
            assert.isAtLeast(box.width - words, 16, 'the reason does not squeeze Send now')
            if (viewport.touch === true) yield* thumbReaches(page)
            yield* paths.shoot(page, `queue-held/${viewport.name}-01-limit.png`)
            yield* Effect.promise(() => header.click())
            yield* seeText(
              page,
              '[data-part="queue-paused"]',
              'The turn reached a limit, and nothing goes on by itself. Switch the account, or send to try again.',
            )
            yield* paths.shoot(page, `queue-held/${viewport.name}-01-limit-open.png`)
            yield* Effect.promise(() => header.click())
            yield* seeGone(page, '[data-part="queue-paused"]')

            const tonight = new Date(WallClock.currentTimeMillis())
            tonight.setHours(23, 40, 0, 0)
            refill.at = tonight.getTime()
            yield* Effect.promise(() => page.reload())
            yield* seeText(page, '#run-wait', 'It runs on its own at that reset.')
            yield* seeGone(page, '#run-failure')
            yield* openStatus(page, '', '[data-part="queue-header"]')
            yield* seeText(page, '[data-part="queue-state"]', 'On hold')
            yield* seeText(page, '[data-part="queue-hold"]', viewport.touch === true ? 'until' : 'usage limit')
            assert.isFalse(yield* holdCut(page), 'the time and the reason both read, on a phone too')
            // No account has room before the refill: the row says that Send now waits as well, and until when.
            yield* seeText(
              page,
              '[data-part="queue-send-waits"]',
              `Send now also waits until ${tonight.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
            )
            const note = yield* Effect.promise(() => page.locator('[data-part="queue-send-waits"]').boundingBox())
            assert.isNotNull(note, 'the note is on the row')
            assert.isAtMost(note.height, 32, 'the note reads on one line')
            if (viewport.touch === true) yield* thumbReaches(page)
            // Nothing works while the limit refills: the countdown card holds the only Stop.
            yield* seeGone(page, '[data-part="working-items"]')
            const clock = tonight.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
            if (tonight.getTime() - WallClock.currentTimeMillis() >= 60 * 60 * 1000) yield* seeText(page, '#run-wait-line', clock)
            yield* paths.shoot(page, `queue-held/${viewport.name}-02-refill.png`)

            yield* Effect.promise(() => send.click())
            yield* seeText(page, '#messages', 'Sent after the limit.')
            yield* seeGone(page, '[data-queue-action="send-paused"]')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the server, then per viewport a turn that fails and one that answers.
      liveTimeout,
    )
  })
})
