import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Console, Effect, FileSystem, Path } from 'effect'
import { fill, notreCli, openSession, openStatus, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Send now on a queued message's row answers like Send now under a sent message (owner 2026-12-24: a person does not tell
 * the two apart). A turn sits in a command while two messages wait, and the server answers late: by the next frame the row
 * says "Sending…" and which command the turn leaves, on the row's own line, so nothing under the pointer moves; once the answer
 * is late it says that; and a refusal takes the line under the words, whole, with the press back.
 *
 * The refusal is a real one: the held call goes on to the server under an operation it does not have. (Naming a missing
 * thread or message is no refusal: the server answers that nothing went.)
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `queue-send-now/{desktop,phone}-0{1-waiting,2-sending,3-slow,4-refused}.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const second = 'then check the release notes against the changelog, link by link, before anything else goes out'

/** Holds the page's `agent.queue.send` calls until `release` sends them on, as an operation the server refuses. */
const holdSends = (page: Page, held: Array<() => void>) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      (ws: WebSocketRoute) => {
        const server = ws.connectToServer()
        if (ws.protocols().includes('vite-hmr')) return
        ws.onMessage(message => {
          const words = String(message)
          if (words.includes('"operation":"agent.queue.send"'))
            held.push(() => server.send(words.replace('"operation":"agent.queue.send"', '"operation":"agent.queue.refused"')))
          else server.send(message)
        })
        server.onMessage(message => ws.send(message))
      },
    ),
  )

/** The second row's box and words, and whether anything in it is cut that has no other way to be read. */
const readRow = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const row = document.querySelectorAll<HTMLElement>('[data-queued]')[1]
      const box = row?.getBoundingClientRect()
      const reason = row?.querySelector<HTMLElement>('[data-part="queue-reason"]') ?? null
      return {
        height: Math.round(box?.height ?? 0),
        top: Math.round(box?.top ?? 0),
        overflows: row === undefined ? true : row.scrollWidth > row.clientWidth + 1,
        going: row?.querySelector('[data-part="queue-going"]')?.textContent ?? '',
        /** The card's words as a person sees them: one of the two is hidden by the page's style. */
        card: document.querySelector<HTMLElement>('[data-part="working-items"] [data-banner-title]')?.innerText.trim() ?? '',
        /** What the card names beside them: the room it has, and its colour. */
        named: ((node: HTMLElement | null) => ({ width: Math.round(node?.clientWidth ?? 0), color: node === null ? '' : getComputedStyle(node).color }))(
          document.querySelector<HTMLElement>('[data-part="working-items"] [data-part="working-detail"]'),
        ),
        goingCut: Array.from(row?.querySelectorAll('[data-part="queue-going"]') ?? []).some(node => node.scrollWidth > node.clientWidth + 1),
        reason: reason?.textContent ?? '',
        reasonGap:
          reason === null
            ? 0
            : Math.round(reason.getBoundingClientRect().top - (row?.querySelector('[data-queue-action="steer"]')?.getBoundingClientRect().bottom ?? 0)),
        reasonCut: reason !== null && reason.scrollWidth > reason.clientWidth + 1,
      }
    }),
  )

/** Presses the second row's Send now twice in one go and reads the row two frames later. */
const pressTwice = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(
      () =>
        new Promise<{ readonly going: string; readonly millis: number }>(resolve => {
          const row = document.querySelectorAll('[data-queued]')[1]
          const button = row?.querySelector<HTMLElement>('[data-queue-action="steer"]')
          const from = performance.now()
          button?.click()
          button?.click()
          requestAnimationFrame(() =>
            requestAnimationFrame(() =>
              resolve({ going: row?.querySelector('[data-part="queue-going"]')?.textContent ?? '', millis: Math.round(performance.now() - from) }),
            ),
          )
        }),
    ),
  )

describe('web: Send now on a queued row', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    // One session per width: a scripted answer plays once, and a page must not open on the other width's running thread.
    it.effect.each(viewports)(
      '$name: answers by the next frame, the card says what the turn leaves, says when the answer is late, and says why it was refused',
      viewport =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gate = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'queue-send-now-' }), 'gate')
          const script = JSON.stringify([
            {
              match: 'Hold',
              toolCalls: [{ name: 'shell_run', params: { command: `while [ ! -e ${gate} ]; do sleep 0.05; done`, description: 'Run the test suite' } }],
            },
            { text: ['Done.'] },
          ])
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'queue-send-now'), { recursive: true })
          const { home, open, pageErrors, paths } = yield* openSession(script, { devArgs: ['--project', project], artifacts: path.join(project, 'artifacts') })
          yield* notreCli(home, ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])])
          yield* notreCli(home, ['config', 'set', 'approvals.mode', 'full-access'])
          // The command stays in the turn however slow the host is: by default it leaves it after 30 s.
          yield* notreCli(home, ['config', 'set', 'tools.shellDetachAfterMs', '0'])

          const page = yield* open(viewport)
          const held: Array<() => void> = []
          yield* holdSends(page, held)
          yield* Effect.promise(() => page.reload())
          yield* seeVisible(page, '#message-draft', 30_000)
          yield* fill(page, '#message-draft', 'Hold')
          yield* press(page, '#message-draft', 'Enter')
          // The card and the queue are folded into the thread's one line until Status is opened.
          yield* openStatus(page, '', '[data-part="working-items"] [data-part="working-detail"]')
          for (const text of ['read the logs first', second]) {
            yield* fill(page, '#message-draft', text)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeVisible(page, `[data-queued]:has-text("${text}")`, 10_000)
          }
          yield* seeText(page, '[data-part="queue-header"]', '2 queued')
          const shoot = (name: string) => paths.shoot(page, `queue-send-now/${viewport.name}-${name}.png`)
          const waiting = yield* readRow(page)
          yield* shoot('01-waiting')

          const pressed = yield* pressTwice(page)
          yield* Console.log(`queue-send-now press ${viewport.name}: "${pressed.going}" after ${String(pressed.millis)} ms`)
          assert.strictEqual(pressed.going, 'Sending…', 'the press is answered by the next frame')
          const sending = yield* readRow(page)
          assert.deepStrictEqual([waiting.card, sending.card], ['Waiting for', 'Not waiting for'], 'the card right above says the turn leaves the command')
          assert.isAtLeast(sending.named.width, 60, `the command's name keeps room beside the longer words (${String(sending.named.width)} px)`)
          assert.notStrictEqual(sending.named.color, waiting.named.color, 'the command goes quieter, so the two states read apart')
          assert.deepStrictEqual([sending.top, sending.height, sending.overflows], [waiting.top, waiting.height, false], 'the row keeps its box')
          yield* shoot('02-sending')

          yield* seeVisible(page, '[data-queued][data-taking="slow"]', 20_000)
          const slow = yield* readRow(page)
          assert.strictEqual(slow.going, 'Waiting for the server.')
          assert.isFalse(slow.goingCut, 'the whole line reads without a hover')
          assert.deepStrictEqual([slow.top, slow.height, slow.overflows], [waiting.top, waiting.height, false])
          yield* shoot('03-slow')

          assert.strictEqual(held.length, 1, 'two presses sent one call')
          for (const release of held) release()
          yield* seeVisible(page, '[data-queued] [data-part="queue-reason"]', 20_000)
          const refused = yield* readRow(page)
          yield* Console.log(`queue-send-now refused ${viewport.name}: ${refused.reason}`)
          assert.match(refused.reason, /^Still queued: .+/u)
          assert.deepStrictEqual(
            [refused.going, refused.card, refused.reasonCut, refused.overflows],
            ['', 'Waiting for', false, false],
            'the whole reason reads, and the row takes a press again',
          )
          assert.isAtMost(refused.reasonGap, 8, 'the reason sits right under the words it is about')
          yield* shoot('04-refused')
          yield* fs.writeFileString(gate, '')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, then a held command and a late answer.
      180_000,
    )
  })
})
