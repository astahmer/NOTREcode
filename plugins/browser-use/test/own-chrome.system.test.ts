import { assert, describe, it } from '@effect/vitest'
import { openSession, openThreads, paletteRow, platform, seeAttached, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Fiber, FileSystem, Path, Schema } from 'effect'
import { site, standIn } from './harness.ts'

/**
 * Browser use as its owner meets it, on the running app at a desk and on a phone: turned on from its page in Discover, the
 * set-up that says what is missing and ticks what is done, then an agent at work without a question. The card of the thread
 * asks about an address of the owner's own network, stops the agent, and is the way back. Last, with “Ask me first” on, the
 * questions before a page and a button. The `browse` command is a stand-in (`fixtures/fake-browse.mjs`), so no Chrome and
 * no extension take part.
 *
 * The card is pressed on the real page, so this also proves that the page is the one place whose answer counts.
 * `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/browser-use/artifacts/{set-up,pair,ready,acting,own-network,stopped,question,button,elsewhere,pay}-{desktop,phone}.webp`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const viewports = [desktop, phone] as const

const Created = Schema.Struct({ id: Schema.String })
const card = '[data-browser-use] [role="status"]'
const button = (label: string) => `${card} [data-card-action="${label}"]`
const step = (id: string, state: 'done' | 'current' | 'todo') => `#discover-steps [data-step="${id}"][data-state="${state}"]`

const waiting = '[data-section="needs-you"]'

/** Both turns end well: a failed one is listed under "Needs you" too, and would hide what the question does. */
const replies = JSON.stringify([
  { match: 'last order', text: ['I will look it up in your Chrome.'] },
  { match: 'Monday', text: ['Nothing is planned on Monday.'] },
])

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/** Loads the app at `query`. The shell takes keys once its plugins answered, which is later than the page's own load. */
const load = Effect.fn('page load')(function* (page: Page, query = '') {
  yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}${query}`))
  yield* seeAttached(page, '#connection[data-status="connected"]')
  yield* seeAttached(page, '[data-wb-root][data-wb-saved="true"]')
})

/** The plugin's page in Discover, read afresh. */
const openPlugin = Effect.fn('plugin page open')(function* (page: Page) {
  yield* load(page)
  yield* paletteRow({ page, query: 'Open Discover', value: 'action:panel.open:discover' })
  yield* seeVisible(page, '#discover-plugins', 30_000)
  yield* click(page, '#discover-open-browser-use')
  yield* seeVisible(page, '#discover-detail')
})

/** Brings the set-up into view. The page redraws it while its other parts arrive, which Playwright's own scroll gives up on. */
const showSteps = (page: Page) =>
  Effect.promise(() => page.locator('#discover-steps').evaluate(steps => steps.scrollIntoView({ block: 'center', behavior: 'instant' })))

const seeFits = Effect.fn('page fits')(function* (page: Page) {
  const over = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
  assert.isAtMost(over, 0, 'nothing runs out of the page')
})

describe('web: Browser use', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'is turned on, set up, asked and stopped from the page',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const browse = yield* standIn({
            connected: false,
            title: 'Your orders',
            outline: ['- button "Show the delivery date" [ref=e1]', '- button "Pay €42.00" [ref=e2]'],
          })
          const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-browser-use-bin-' })
          const artifacts = path.join(import.meta.dirname, '..', 'artifacts')
          const { invoke, open, pageErrors, paths } = yield* openSession(replies, {
            // The question, the answer and a lifted stop are the owner's: the page speaks as this scratch home's owner.
            env: { PATH: `${bin}:${globalThis.process.env.PATH ?? ''}`, NOTRECODE_WEB_OWNER: '1' },
            artifacts,
          })
          const pages = yield* Effect.forEach(viewports, viewport => Effect.map(open(viewport), page => ({ page, viewport })))
          const onBoth = <A, E, R>(each: (page: Page, viewport: Viewport) => Effect.Effect<A, E, R>) =>
            Effect.forEach(pages, ({ page, viewport }) => each(page, viewport), { discard: true })
          // The pointer rests on what was pressed last: away from it, no button is drawn hovered.
          const shoot = (page: Page, viewport: Viewport, name: string) =>
            Effect.andThen(
              Effect.promise(() => page.mouse.move(0, 0)),
              paths.shoot(page, `${name}-${viewport.name}.png`),
            )
          const first = pages[0]?.page
          if (first === undefined) return assert.fail('no page')

          // Off until its owner turns it on, under its plain name.
          yield* openPlugin(first)
          yield* seeText(first, '#discover-detail', 'Browser use')
          yield* seeVisible(first, '#discover-toggle[data-state="disabled"]')
          yield* click(first, '#discover-toggle')
          yield* seeVisible(first, '#discover-toggle[data-state="enabled"]', 20_000)

          // Nothing is installed: the first step is the one to take, and it says what to run.
          yield* onBoth((page, viewport) =>
            Effect.gen(function* () {
              yield* openPlugin(page)
              yield* seeVisible(page, step('browse', 'current'), 20_000)
              yield* seeText(page, step('browse', 'current'), 'npm install -g @opencode/browse@0.5.2')
              // What a later step takes waits for its turn, and a phone meets the set-up before the pictures.
              yield* seeGone(page, `${step('extension', 'todo')} button`)
              yield* seeAttached(page, viewport.touch === true ? '#discover-steps ~ #discover-shots' : '#discover-shots ~ #discover-steps')
              yield* seeFits(page)
              yield* showSteps(page)
              yield* shoot(page, viewport, 'set-up')
            }),
          )
          // Back from the terminal, the same page looks again when asked to.
          yield* fs.symlink(browse.command, path.join(bin, 'browse'))
          yield* click(first, '[data-part="setup-check"]')
          yield* seeVisible(first, step('extension', 'current'), 20_000)
          // The last step says what an agent can do from then on.
          yield* seeText(first, step('extension', 'current'), 'buy, send or delete in your name without asking')
          yield* onBoth((page, viewport) =>
            Effect.gen(function* () {
              yield* openPlugin(page)
              yield* seeVisible(page, step('extension', 'current'), 20_000)
              yield* seeFits(page)
              yield* showSteps(page)
              yield* shoot(page, viewport, 'pair')
            }),
          )
          yield* browse.now({ connected: true })
          yield* onBoth((page, viewport) =>
            Effect.gen(function* () {
              yield* openPlugin(page)
              yield* seeVisible(page, step('extension', 'done'), 20_000)
              // Nothing is left to do, so the pictures come first again, on a phone too.
              yield* seeAttached(page, '#discover-shots ~ #discover-steps')
              yield* showSteps(page)
              yield* shoot(page, viewport, 'ready')
            }),
          )

          const { id: thread } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Find my last order' }))
          yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'When does my last order arrive?' }] })
          yield* onBoth(page => load(page, `?thread=${encodeURIComponent(thread)}`))
          const openAt = (url: string) => invoke('chrome.open', { threadId: thread, url })
          const opened = Effect.map(browse.ran, calls =>
            calls.filter(call => call.name === 'tabs' && call.input['action'] === 'new').map(call => call.input['url']),
          )
          const clicked = Effect.map(browse.ran, calls => calls.filter(call => call.name === 'click').map(call => call.input['ref']))

          // As it comes: a page opens and a button is pressed, and nobody was asked.
          yield* openAt(`${site}/orders`)
          yield* invoke('chrome.click', { threadId: thread, ref: 'e1' })
          assert.deepStrictEqual([yield* opened, yield* clicked], [[`${site}/orders`], ['e1']])
          yield* onBoth((page, viewport) =>
            Effect.gen(function* () {
              yield* seeText(page, card, 'The agent is using your Chrome on shop.example')
              yield* seeVisible(page, button('Stop using Chrome'))
              yield* seeGone(page, button('Yes, allow'))
              yield* seeFits(page)
              yield* shoot(page, viewport, 'acting')
            }),
          )

          // An address of the owner's own network is the one thing still asked about.
          const router = yield* Effect.forkChild(Effect.exit(openAt('http://192.168.1.1/admin')), { startImmediately: true })
          yield* onBoth((page, viewport) =>
            Effect.gen(function* () {
              yield* seeVisible(page, button('Yes, allow'), 30_000)
              yield* seeText(page, card, 'Let the agent open 192.168.1.1, on this computer or your own network?')
              yield* seeFits(page)
              yield* shoot(page, viewport, 'own-network')
            }),
          )
          yield* click(first, button('No'))
          assert.strictEqual((yield* Fiber.join(router))._tag, 'Failure')
          yield* onBoth(page => seeGone(page, button('Yes, allow')))

          yield* click(first, button('Stop using Chrome'))
          yield* onBoth((page, viewport) =>
            Effect.gen(function* () {
              yield* seeVisible(page, button('Let it use Chrome again'), 20_000)
              yield* seeText(page, card, 'You stopped it.')
              yield* shoot(page, viewport, 'stopped')
            }),
          )
          assert.strictEqual((yield* Effect.exit(openAt(site)))._tag, 'Failure', 'a stop holds')
          yield* click(first, button('Let it use Chrome again'))
          yield* onBoth(page => seeGone(page, card))

          // Switched on by who wants it: a question before the first page, and before each button.
          yield* invoke('config.set', { key: 'browser-use.askFirst', value: true })
          const opening = yield* Effect.forkChild(openAt(`${site}/orders`), { startImmediately: true })
          yield* onBoth((page, viewport) =>
            Effect.gen(function* () {
              yield* seeVisible(page, button('Yes, allow'), 30_000)
              for (const label of ['Yes, allow', 'No']) {
                const box = yield* Effect.promise(() => page.locator(button(label)).boundingBox())
                if (viewport.touch === true) assert.isAtLeast(box?.height ?? 0, 44, `a finger finds ${label}`)
              }
              yield* seeFits(page)
              yield* shoot(page, viewport, 'question')
            }),
          )
          assert.lengthOf(yield* opened, 1, 'nothing opens before the yes')
          yield* click(first, button('Yes, allow'))
          yield* Fiber.join(opening)
          assert.lengthOf(yield* opened, 2)
          // The question before a button: its words, the site, and what the yes covers. One that pays says so.
          const asks = [
            { ref: 'e1', name: 'button', says: ['Press the button “Show the delivery date” on shop.example?', 'Yes covers this one press only.'], reply: 'No' },
            {
              ref: 'e2',
              name: 'pay',
              says: [
                'Press the button “Pay €42.00” on shop.example?',
                'It looks like it pays or sends something in your name.',
                'Yes covers this one press only.',
              ],
              reply: 'Yes, press once',
            },
          ]
          const { id: other } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Plan the week' }))
          yield* invoke('messages.send', { thread: other, parts: [{ _tag: 'Text', text: 'What is on Monday?' }] })
          for (const { ref, name, says, reply } of asks) {
            // The question that pays finds its owner in another thread: the open list moves the row at once, and the bell counts.
            const elsewhere = name === 'pay'
            if (elsewhere)
              yield* onBoth((page, viewport) =>
                Effect.gen(function* () {
                  yield* load(page, `?thread=${encodeURIComponent(other)}`)
                  yield* openThreads(page, viewport)
                  yield* seeVisible(page, `[data-thread="${thread}"]`, 20_000)
                  // An agent at work needs nobody. The list first shows the row where it stood at the last visit, then checks it.
                  yield* seeGone(page, `${waiting} [data-thread="${thread}"]`)
                }),
              )
            const pressing = yield* Effect.forkChild(Effect.exit(invoke('chrome.click', { threadId: thread, ref })), { startImmediately: true })
            if (elsewhere)
              yield* onBoth((page, viewport) =>
                Effect.gen(function* () {
                  yield* seeVisible(page, `${waiting} [data-thread="${thread}"]`, 20_000)
                  if (viewport.touch !== true) yield* seeText(page, '[data-badge="open-notifications"]', '1')
                  yield* seeFits(page)
                  yield* shoot(page, viewport, 'elsewhere')
                  yield* click(page, `${waiting} [data-thread="${thread}"]`)
                }),
              )
            yield* onBoth((page, viewport) =>
              Effect.gen(function* () {
                yield* seeVisible(page, button('Yes, press once'), 30_000)
                for (const line of says) yield* seeText(page, card, line)
                yield* seeFits(page)
                yield* shoot(page, viewport, name)
              }),
            )
            yield* click(first, button(reply))
            assert.strictEqual((yield* Fiber.join(pressing))._tag, reply !== 'No' ? 'Success' : 'Failure')
            yield* onBoth(page => seeGone(page, button('Yes, press once')))
          }
          assert.deepStrictEqual(yield* clicked, ['e1', 'e2'], 'only the button that got a yes is pressed')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, then fourteen page loads and twenty pictures on two widths.
      180_000,
    )
  })
})
