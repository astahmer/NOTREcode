import { assert, describe, it } from '@effect/vitest'
import { expect, type Page, type WebSocketRoute } from '@playwright/test'
import { Console, Effect, FileSystem, Path } from 'effect'
import { fill, openSession, platform, press, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A message queued on a slow machine is always somewhere on the page (owner 2026-12-24: "i queued 2 messages … i have
 * actually no idea if they were properly sent.. they just.. dont appear anywhere"). Status stays closed, as a page opens.
 * One message is pressed before its thread exists and answered after a minute; one never reached the server when the page is reloaded, and goes again by its
 * own button, never through a server that cannot say whether it has it; one arrived with its answer lost; one carries a
 * picture; and a second tab shows them all. Each is in the queue once, and in the thread once.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `queue-stays-visible/{desktop,phone}-0{1-not-sent,2-reloaded,3-queue-unread,4-queued,5-offline,6-stalled}.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const slow = 'check the slow answer'
const words = 'then check the release notes'
const arrived = 'say what is left'
const chart = 'look at this chart'
/** The pages' clock is moved past each wait the page has: a minute without an answer, and a press old enough to ask about. */
const minute = 60_000

/** What the page's connection does with the queue's calls: `held` calls wait for `release`, `deaf` drops every answer. */
interface Wire {
  held: 'none' | 'threads.create' | 'agent.queue.add' | 'agent.queue.list' | 'agent.queue.find' | 'artifacts.put'
  deaf: boolean
  /** A server from before `agent.queue.find`. */
  old: boolean
  readonly waiting: Array<() => void>
  /** What crossed it, both ways, for the step that waits in vain. */
  readonly crossed: Array<string>
  /** The network is gone: open connections close, and new ones are refused. */
  cut: boolean
  readonly links: Set<WebSocketRoute>
  /** The page's own checks that its connection is alive, still without an answer. */
  pings: number
}

const slowWire = (page: Page, wire: Wire) =>
  Effect.promise(() =>
    page.context().routeWebSocket(
      () => true,
      (ws: WebSocketRoute) => {
        if (wire.cut && !ws.protocols().includes('vite-hmr')) {
          void ws.close()
          return
        }
        const server = ws.connectToServer()
        if (ws.protocols().includes('vite-hmr')) return
        wire.links.add(ws)
        wire.crossed.push('opened')
        ws.onMessage(message => {
          if (String(message).includes('"_tag":"Ping"')) wire.pings++
          // One message of the page can carry several calls.
          const calls = Array.from(String(message).matchAll(/"operation":"([^"]+)"/gu), ([, operation]) => operation)
          wire.crossed.push(`> ${calls.length === 0 ? String(message).slice(0, 80) : calls.join(', ')}`)
          const asked = wire.old ? String(message).replaceAll('"operation":"agent.queue.find"', '"operation":"agent.queue.unheard"') : message
          if (wire.held !== 'none' && String(message).includes(`"operation":"${wire.held}"`)) wire.waiting.push(() => server.send(asked))
          else server.send(asked)
        })
        server.onMessage(message => {
          if (String(message).includes('"_tag":"Pong"')) wire.pings--
          if (!wire.deaf) ws.send(message)
        })
      },
    ),
  )

const release = (wire: Wire) =>
  Effect.sync(() => {
    wire.held = 'none'
    for (const send of wire.waiting.splice(0)) send()
  })

/** How often a person sees the text, the message box aside: above the composer, and as a message of the thread. */
const seen = (page: Page, text: string) =>
  Effect.promise(() =>
    page.evaluate(said => {
      const count = (root: Element) => {
        let found = 0
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          const { parentElement: parent, textContent } = walker.currentNode
          const drawn = parent?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true
          if (textContent?.includes(said) === true && drawn && parent.closest('#message-draft, [contenteditable]') === null) found++
        }
        return found
      }
      const queue = document.querySelector('[data-part="queue"]')
      const waiting = queue === null ? 0 : count(queue)
      return { waiting, thread: count(document.body) - waiting }
    }, text),
  )

const card = '[data-part="queue"]'
const queueRow = `${card} [data-part="queue-header"]`
const sendAgain = `${card} [data-queue-action="send-unconfirmed"]`

/** A small picture, pasted into the message box as a screenshot is. */
const pastePicture = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 240
      canvas.height = 150
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (blob === null) throw new Error('no png')
      const transfer = new DataTransfer()
      transfer.items.add(new File([blob], 'chart.png', { type: 'image/png' }))
      document.querySelector<HTMLTextAreaElement>('#message-draft')?.focus()
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }))
    }),
  )

/** Whether this browser gives up its copy of the message: the server was read to hold it. */
const letGo = (page: Page, text: string) =>
  Effect.promise(() =>
    page
      .waitForFunction(said => !Object.entries(localStorage).some(([key, value]) => key.startsWith('notrecode.outbox.') && value.includes(said)), text, {
        timeout: 20_000,
      })
      .then(
        () => true,
        () => false,
      ),
  )

describe('web: a queued message on a slow machine', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(viewports)(
      '$name: stays on screen through a late answer, a reload, a lost answer, an unread queue and a second tab, and reaches the thread once',
      viewport =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gate = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'queue-stays-visible-' }), 'gate')
          const script = JSON.stringify([
            {
              match: 'Hold',
              toolCalls: [{ name: 'shell_run', params: { command: `while [ ! -e ${gate} ]; do sleep 0.05; done`, description: 'Run the test suite' } }],
            },
            { text: ['First done.'] },
            ...Array.from({ length: 4 }, (_, index) => ({ text: [`Queued ${index + 1} done.`] })),
          ])
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'queue-stays-visible'), { recursive: true })
          const { invoke, open, pageErrors, paths } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          // Set through the server, so each one holds before the first turn: a file written beside it is read later on a busy host.
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['shell.run'] }] })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          yield* invoke('config.set', { key: 'tools.shellDetachAfterMs', value: 0 })

          const page = yield* open(viewport)
          const wire: Wire = { held: 'none', deaf: false, old: false, waiting: [], crossed: [], cut: false, links: new Set(), pings: 0 }
          yield* slowWire(page, wire)
          yield* Effect.promise(() => page.clock.install())
          yield* Effect.promise(() => page.reload())
          yield* seeVisible(page, '#message-draft', 30_000)
          // The next message is pressed while the server has not even made the thread of the first one.
          wire.held = 'threads.create'
          yield* fill(page, '#message-draft', 'Hold')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeVisible(page, '[data-composer-send="queue"], [data-queue-send], button[aria-label^="Queue"], button[aria-label^="Stop"]', 20_000)
          const shoot = (name: string) => paths.shoot(page, `queue-stays-visible/${viewport.name}-${name}.png`)
          const faults: Array<string> = []
          const seeGoneText = (at: Page, text: string) =>
            seeGone(at, `${card}:has-text("${text}")`).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            )
          /** Every step is looked at, so one run says all that is wrong. */
          const check = Effect.fnUntraced(function* (step: string, holds: boolean) {
            yield* Console.log(`queue-stays-visible ${viewport.name}: ${step}: ${holds ? 'yes' : 'NO'}`)
            if (!holds) faults.push(step)
          })
          const sees = (selector: string) =>
            seeVisible(page, selector, 8_000).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            )

          const later = (millis: number) => Effect.promise(() => page.clock.fastForward(millis))
          const reload = Effect.promise(() => page.reload()).pipe(Effect.andThen(seeVisible(page, '#message-draft', 30_000)))
          const pressed = (text: string) => fill(page, '#message-draft', text).pipe(Effect.andThen(press(page, '#message-draft', 'Enter')))
          const nextFrame = Effect.promise(() => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))))
          const queued = (count: number) =>
            seeText(page, queueRow, `${count} queued`).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            )

          const again = Effect.promise(() => page.locator(sendAgain).first().click())
          /** The page's call reached the wire: on a busy host the code that makes it can take a while to load. */
          const heldCall = Effect.promise(() => expect.poll(() => wire.waiting.length, { timeout: 30_000 }).toBe(1)).pipe(
            Effect.tapCause(() =>
              Effect.promise(() => page.locator('body').innerText()).pipe(
                Effect.flatMap(text =>
                  Console.log(`queue-stays-visible ${viewport.name}: no ${wire.held}\n${wire.crossed.slice(-40).join('\n')}\n${text.slice(-1500)}`),
                ),
              ),
            ),
          )

          yield* heldCall
          yield* pressed(slow)
          yield* nextFrame
          yield* check('a press shows by the next frame, before its thread exists', (yield* seen(page, slow)).waiting === 1)

          // The thread is made; the server answers the queue after a minute.
          yield* release(wire)
          wire.held = 'agent.queue.add'
          yield* check('the thread line counts it before any answer', yield* sees('[data-part="thread-line"]:has-text("1 queued")'))
          yield* later(minute)
          yield* check('after a minute it says it is not sent yet', yield* sees(`${card}:has-text("Not sent yet")`))
          yield* shoot('01-not-sent')
          yield* release(wire)
          yield* check('the late answer leaves it in the queue once', yield* seeGoneText(page, 'Not sent yet'))
          yield* check('one message is queued', yield* queued(1))
          yield* check('the thread line says the turn works, with no reload', yield* sees('[data-part="thread-line"] [data-part="line-working"]:visible'))

          // The page is reloaded before the server ever had the next one, a picture with it: the call is gone with the page.
          wire.held = 'agent.queue.add'
          yield* fill(page, '#message-draft', words)
          yield* pastePicture(page)
          yield* seeVisible(page, '#attachment-tray [data-part="pending-file"] img')
          yield* press(page, '#message-draft', 'Enter')
          yield* check('two messages are queued', yield* queued(2))
          wire.waiting.length = 0
          wire.old = true
          yield* reload
          yield* check('the words are back after a reload', yield* sees(`${card}:has-text("${words}")`))
          yield* later(minute)
          yield* check('it says nobody confirmed it', yield* sees(`${card}:has-text("Not confirmed")`))
          const box = (selector: string) => Effect.promise(() => page.locator(selector).first().boundingBox())
          const textLeft = (selector: string) =>
            Effect.promise(() =>
              page
                .locator(selector)
                .first()
                .evaluate(element => element.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(element).paddingLeft)),
            )
          // Owner 2026-12-25: every banner's `>` is at its left, before the words, and stands over the message box's first letter.
          const mark = yield* box(`${queueRow} [data-banner-chevron]`)
          const fold = (mark?.x ?? 0) + (mark?.width ?? 0) / 2
          const [title, typed] = [yield* textLeft(`${queueRow} [data-banner-title]`), yield* textLeft('#message-draft')]
          yield* check(`the queue's fold stands over the message box's first letter (${fold} and ${typed})`, Math.abs(fold - typed) <= 1)
          yield* check(`and its words follow the fold (${title} after ${fold})`, title > fold && title - fold <= 20)
          const next = yield* textLeft(`${card} [data-part="queue-next"]`)
          yield* check(`its message starts at or after its title, never under the fold (${next} and ${title})`, next >= title - 1)
          const shown = (yield* box(`${card} [data-part="queue-next"]`))?.width ?? 0
          yield* check(`its message has room beside Send again (${shown} px)`, shown >= 150)
          yield* shoot('02-reloaded')

          // A server that cannot say whether it has the message is sent nothing.
          wire.held = 'none'
          yield* again
          yield* check('an older server is not sent it again', yield* sees(`body:has-text("Not sent again")`))
          yield* check('and the row stays', yield* sees(`${card}:has-text("Not confirmed")`))

          // One press sends it, also while the page itself asks the older server: that refusal is not the answer to the press.
          wire.held = 'agent.queue.find'
          yield* later(minute)
          yield* heldCall
          wire.old = false
          yield* again
          yield* nextFrame
          const answered = yield* Effect.promise(() => page.locator(card).innerText())
          yield* check('the press says Sending… by the next frame', answered.includes('Sending…') && !answered.includes('Not confirmed'))
          // The page is reloaded while the picture is still on its way: the message and its picture stay.
          const finds = wire.waiting.splice(0)
          wire.held = 'artifacts.put'
          for (const send of finds) send()
          yield* heldCall
          yield* check('it says it uploads', yield* sees(`${card}:has-text("Uploading…")`))
          wire.waiting.length = 0
          wire.cut = true
          for (const link of wire.links) yield* Effect.promise(() => link.close())
          wire.links.clear()
          yield* check('offline, it says at once that it waits', yield* sees(`${card}:has-text("Waiting for the connection…")`))
          yield* shoot('05-offline')
          wire.cut = false
          yield* heldCall
          yield* check('back, the upload goes on by itself', yield* sees(`${card}:has-text("Uploading…")`))
          // A second at a time, each check of the connection answered before the next: a jump would drop a live connection.
          wire.pings = 0
          for (let second = 0; second < 33; second++) {
            yield* Effect.promise(() => page.clock.fastForward(1_000))
            yield* Effect.promise(() => expect.poll(() => wire.pings, { timeout: 15_000 }).toBeLessThanOrEqual(0))
          }
          yield* check('thirty seconds without an answer say nobody confirmed it', yield* sees(`${card}:has-text("Not confirmed")`))
          yield* shoot('06-stalled')
          wire.waiting.length = 0
          yield* again
          yield* heldCall
          wire.waiting.length = 0
          wire.held = 'none'
          yield* reload
          yield* later(minute)
          yield* check('a reload during the upload leaves it unconfirmed', yield* sees(`${card}:has-text("Not confirmed")`))
          yield* check('with its words and its picture', yield* sees(`${card}:has-text("${words}"):has-text("@Image1")`))

          yield* again
          yield* check('Send again puts it in the queue', yield* seeGoneText(page, 'Not confirmed'))
          yield* check('the server has it, so this browser lets its copy go', yield* letGo(page, words))
          yield* check('two messages are queued, not three', yield* queued(2))

          // The next one arrives, and its answer is lost with the page.
          wire.deaf = true
          yield* pressed(arrived)
          yield* nextFrame
          yield* Effect.promise(() => page.reload())
          wire.deaf = false
          // Nor does the server say what the queue holds.
          wire.held = 'agent.queue.list'
          yield* reload
          yield* check('an unread queue still says something', yield* sees('[data-queue-shown]'))
          yield* later(minute)
          yield* shoot('03-queue-unread')
          yield* release(wire)
          yield* check('three messages are queued', yield* queued(3))

          // A second tab of the same browser, while the last one is unanswered. A press joins the queue once the reloaded page knows a turn runs (^dk8ry5wc).
          yield* check('the reloaded page says the turn works', yield* sees('[data-part="thread-line"] [data-part="line-working"]:visible'))
          wire.held = 'agent.queue.add'
          yield* pressed(chart)
          const second = yield* Effect.promise(async () => {
            const opened = page.context().waitForEvent('page')
            await page.evaluate(() => window.open(location.href))
            return opened
          })
          yield* seeVisible(second, '#message-draft', 30_000)
          yield* check(
            'a second tab counts it too',
            yield* seeText(second, queueRow, '4 queued').pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            ),
          )
          yield* release(wire)
          yield* check('the first tab holds each once', yield* queued(4))
          yield* shoot('04-queued')

          yield* fs.writeFileString(gate, '')
          yield* seeText(page, 'body', 'Queued 4 done.').pipe(Effect.catchCause(() => check('every queued message got its turn', false)))
          for (const [tab, name] of [
            [page, 'first'],
            [second, 'second'],
          ] as const) {
            yield* seeGone(tab, queueRow).pipe(Effect.catchCause(() => check(`the ${name} tab's queue row goes once it is empty`, false)))
            for (const text of [slow, words, arrived, chart]) {
              const { waiting, thread } = yield* seen(tab, text)
              yield* check(`${name} tab: "${text}" is in the thread once (${waiting}+${thread})`, waiting === 0 && thread === 1)
            }
          }
          yield* check('its picture is in the thread', yield* sees('#messages :is([data-part="file-image"], [data-part="inline-image"]) img'))
          assert.deepStrictEqual(faults, [])
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, then a held command, three reloads and late answers.
      240_000,
    )
  })
})
