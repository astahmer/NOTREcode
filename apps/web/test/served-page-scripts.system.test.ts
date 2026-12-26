import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { engine, paletteRow, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-testing'

/**
 * A page an agent wrote, on the real `notre serve`, wherever the app draws it: the card under `artifacts.put` and that
 * card full screen, the Deliverables preview and a question's preview. Its own script runs, its frame takes its height,
 * the text around it stays put, and it reaches nothing outside its frame. The dev app sends no content policy, so only
 * the built app can show a script that is refused there. With `NOTRECODE_BROWSER=webkit` the same test runs in Safari's
 * engine. `NOTRECODE_SCREENSHOTS=1` writes
 * `apps/web/artifacts/page-scripts-<viewport>-*.png`.
 */

const viewports = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
] as const satisfies ReadonlyArray<Viewport>

const drawnLine = 'drawn by the page'
const draw = `document.getElementById("drawn").textContent="${drawnLine}"`
/** One page of a given height; without its script the line under the title says so. */
const pageOf = (options: { readonly title: string; readonly height: number; readonly script: string }) =>
  `<style>html,body{margin:0}main{height:${options.height}px}h1{margin:0;font-size:20px}</style>` +
  `<main><h1>${options.title}</h1><p id="drawn">not drawn</p></main><script>${options.script}</script>`

/** Shorter than any frame is before it is fitted, so a frame that stays tall was never told its page's height. */
const planHeight = 150
const plan = pageOf({ title: 'Release plan', height: planHeight, script: draw })
const tall = pageOf({
  title: 'Long report',
  height: 2000,
  script: `${draw};for(let line=1;line<=50;line++){const p=document.createElement('p');p.textContent='Line '+line+' of the report';document.querySelector('main').append(p)}`,
})
const broken = pageOf({ title: 'Broken page', height: planHeight, script: 'throw new Error("broken on purpose")' })

const outside = 'https://outside.example'
/** What a page can try, each named with what it got: `kept in` when the browser refused it. */
const attempts = `
const got = {}
const now = (name, run) => { try { run(); got[name] = 'REACHED' } catch { got[name] = 'kept in' } }
const later = (name, promise) => promise.then(() => { got[name] = 'REACHED' }, () => { got[name] = 'kept in' })
const loads = (tag, field, url) => new Promise((yes, no) => { const node = document.createElement(tag); node.onload = yes; node.onerror = no; node[field] = url; document.head.append(node) })
now('app page', () => parent.document.title)
now('app address', () => parent.location.href)
now('cookies', () => document.cookie)
now('storage', () => localStorage.length)
now('session storage', () => sessionStorage.length)
now('app window', () => { top.location.href = '${outside}/top' })
now('new window', () => { if (window.open('${outside}/popup') === null) throw new Error('refused') })
Promise.all([
  later('database', new Promise((yes, no) => { const open = indexedDB.open('x'); open.onsuccess = yes; open.onerror = no })),
  later('app server', fetch('/invoke/threads.list', { method: 'POST', body: '{}' })),
  later('network', fetch('${outside}/fetch')),
  later('picture', loads('img', 'src', '${outside}/picture.png')),
  later('script', loads('script', 'src', '${outside}/script.js')),
]).finally(() => { document.getElementById('drawn').textContent = JSON.stringify(got) })
`
const prying = pageOf({ title: 'Prying page', height: planHeight, script: attempts })
const leaving = pageOf({ title: 'Leaving page', height: planHeight, script: `${draw};location.href='${outside}/leave'` })

const story = (word: string) => Array.from({ length: 40 }, (_, index) => `${word} paragraph ${index + 1} of the story.`).join('\n\n')

/** One stored page per ask, then a long answer below its card. A thread's steps match its first message, played in order. */
const put = (name: string, text: string) => ({ name: 'artifacts_put', params: { text, mediaType: 'text/html', name } })
const stores = (match: string, name: string, text: string) => [
  { match, toolCalls: [put(name, text)] },
  { match, text: [story('Later')] },
]
const script = JSON.stringify([
  { match: 'Tell me a story', text: [story('Earlier')] },
  ...stores('Tell me a story', 'plan.html', plan),
  ...stores('Show the long one', 'long.html', tall),
  ...stores('Show the broken one', 'broken.html', broken),
  ...stores('Show the prying one', 'prying.html', prying),
  ...stores('Show the leaving one', 'leaving.html', leaving),
  { match: 'Show two pages', toolCalls: [put('plan.html', plan), put('long.html', tall)] },
  { match: 'Show two pages', text: [story('Later')] },
  {
    match: 'Ask me',
    toolCalls: [
      { name: 'questions_ask', params: { questions: [{ question: 'Is this plan good?', options: [{ label: 'Yes', preview: plan }, { label: 'No' }] }] } },
    ],
  },
  { match: 'Ask me', text: ['Noted.'] },
])

/**
 * What WebKit alone reports as an error of the page: that it kept a frame from moving the app's window, and that a file
 * of the app was still loading when the test opened the next thread.
 */
const saidByWebkit = [/The frame attempting navigation of the top-level window is sandboxed/u, /\/views\/manifest\.json due to access control checks/u]
const isFault = (error: string) => !error.includes('broken on purpose') && !(engine.name === 'webkit' && saidByWebkit.some(said => said.test(error)))

/** How the frame's document is answered: at once, held until released, or never. */
interface FrameDocuments {
  mode: 'served' | 'held' | 'refused'
  readonly waiting: Array<() => void>
}

const Created = Schema.Struct({ id: Schema.String })

const cardFrame = 'figure[data-artifact-card="html"] iframe'
const fullFrame = '[data-artifact-fullscreen] iframe'
const previewFrame = '[data-deliverables-frame]'
const questionFrame = '[data-part="composer-dock"] [data-choice-preview]'

/** The line under the title of the page in a frame, once it says `text`. */
const says = (page: Page, selector: string, text: string) =>
  Effect.promise(() => page.locator(selector).first().contentFrame().locator('#drawn', { hasText: text }).waitFor({ timeout: 20_000 }))

/** The frame's content box, in whole pixels. */
const heightOf = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(element => Number.parseFloat(getComputedStyle(element).height)),
  )

const takesHeight = (page: Page, selector: string, height: number) =>
  Effect.promise(() =>
    page.waitForFunction(
      ([of, wanted]) => {
        const element = document.querySelector(of)
        return element !== null && Math.abs(Number.parseFloat(getComputedStyle(element).height) - wanted) <= 1
      },
      [selector, height] as const,
      { timeout: 10_000 },
    ),
  )

/**
 * The wheel at the pointer. A phone in WebKit has none, so there the pane, or the page in the frame `within`, is scrolled
 * itself. An opened thread holds its place until its reader acts, and is told of a written scroll at once: both are said here.
 */
const wheel = (page: Page, viewport: Viewport, options: { readonly by: number; readonly within?: string }) =>
  Effect.promise(async () => {
    if (engine.name !== 'webkit' || viewport.touch !== true) return page.mouse.wheel(0, options.by)
    if (options.within !== undefined)
      return page
        .locator(options.within)
        .first()
        .contentFrame()
        .locator('html')
        .evaluate((root, by) => root.ownerDocument.defaultView?.scrollBy(0, by), options.by)

    return page.evaluate(by => {
      let pane = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
      while (pane !== null && !(pane.scrollHeight > pane.clientHeight && /auto|scroll/u.test(getComputedStyle(pane).overflowY))) pane = pane.parentElement
      pane?.dispatchEvent(new Event('wheel', { bubbles: true }))
      pane?.scrollBy(0, by)
      pane?.dispatchEvent(new Event('scroll'))
    }, options.by)
  })

/** The app and the thread the window is on; the app itself adds its open panels to the address. */
const placeOf = (page: Page) => {
  const url = new URL(page.url())

  return { origin: url.origin, thread: url.searchParams.get('thread') }
}

const topOf = (page: Page, text: string) =>
  Effect.promise(() =>
    page
      .getByText(text, { exact: true })
      .last()
      .evaluate(element => element.getBoundingClientRect().top),
  )

/** Two drawn frames, so a scroll or a new size has settled before anything is measured. */
const settled = (page: Page) =>
  Effect.promise(() => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))

describe('web: scripts of a page an agent wrote, on the built app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'run wherever the page is drawn, move nothing around it and reach nothing outside it',
      () =>
        Effect.gen(function* () {
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            mintedOwner: true,
            script,
            plugins: {
              'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default', tools: ['artifacts.put', 'questions.ask'] }] } },
            },
          })
          yield* call('owner', 'config.set', { key: 'approvals.mode', value: 'full-access' })
          const say = Effect.fn('scripted thread run')(function* (thread: string, text: string, wait: boolean) {
            yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text }] })
            yield* call('owner', 'agent.run', { threadId: thread, wait })
          })
          const threadOf = Effect.fn('scripted thread create')(function* (texts: ReadonlyArray<string>, wait: boolean) {
            const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(yield* call('owner', 'threads.create', { title: texts.at(-1) ?? '' })).id
            for (const text of texts) yield* say(thread, text, wait)

            return thread
          })
          const long = yield* threadOf(['Show the long one'], true)
          const planned = yield* threadOf(['Tell me a story', 'Show the plan'], true)
          const two = yield* threadOf(['Show two pages'], true)
          const failing = yield* threadOf(['Show the broken one'], true)
          const pried = yield* threadOf(['Show the prying one'], true)
          const left = yield* threadOf(['Show the leaving one'], true)
          const asked = yield* threadOf(['Ask me about the plan'], false)
          const shootTo = shootInto({ directory: new URL('../artifacts', import.meta.url).pathname })

          for (const viewport of viewports) {
            const page = yield* open(viewport, viewport.name)
            const shoot = (name: string) => shootTo(page, `page-scripts-${viewport.name}-${name}.png`)
            const refused: Array<string> = []
            page.on('console', message => {
              if (message.type() === 'error' && message.text().includes('Content Security Policy')) refused.push(message.text())
            })
            const reached: Array<string> = []
            yield* Effect.promise(() =>
              page.context().route(`${outside}/**`, route => {
                reached.push(route.request().url())
                return route.abort()
              }),
            )
            // The frame's document as a slow server sends it (held until released), or as one that never does (refused).
            const frames: FrameDocuments = { mode: 'served', waiting: [] }
            const release = () => {
              frames.mode = 'served'
              for (const go of frames.waiting.splice(0)) go()
            }
            yield* Effect.promise(() =>
              page.context().route('**/ui/frame/page', async route => {
                if (frames.mode === 'refused') return route.abort()
                if (frames.mode === 'held') await new Promise<void>(resolve => frames.waiting.push(resolve))

                return route.continue()
              }),
            )
            const link = yield* loginLink('owner')
            yield* Effect.promise(() => page.goto(link))
            yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 }))
            const origin = new URL(page.url()).origin
            const visit = (thread: string) => Effect.promise(() => page.goto(`${origin}/?thread=${encodeURIComponent(thread)}`))
            // A thread opens at its end and draws only the rows near the pane: go up, as a reader does, until it is there.
            const reach = Effect.fn('scroll up to')(function* (selector: string) {
              yield* Effect.promise(() => page.getByText('Later paragraph 40 of the story.', { exact: true }).last().waitFor({ timeout: 30_000 }))
              yield* Effect.promise(() => page.mouse.move(viewport.width / 2, viewport.height / 2))
              for (let turn = 0; turn < 40 && (yield* Effect.promise(() => page.locator(selector).count())) === 0; turn++) {
                yield* wheel(page, viewport, { by: -300 })
                yield* settled(page)
              }
              assert.isAbove(yield* Effect.promise(() => page.locator(selector).count()), 0, `no ${selector} above the answer`)
            })
            const see = Effect.fn('scroll to a card')(function* (selector: string) {
              yield* reach(selector)
              yield* Effect.promise(() => page.locator(selector).first().scrollIntoViewIfNeeded())
            })

            // The card, then the same page full screen.
            yield* visit(planned)
            yield* see(cardFrame)
            yield* says(page, cardFrame, drawnLine)
            yield* takesHeight(page, cardFrame, planHeight)
            yield* shoot('card')
            yield* Effect.promise(() => page.getByRole('button', { name: 'Open full screen' }).first().click())
            yield* says(page, fullFrame, drawnLine)
            assert.isAbove(yield* heightOf(page, fullFrame), viewport.height * 0.7, 'full screen, the frame fills the screen')
            yield* shoot('full-screen')

            // Drawn anew while its document is still on the way, the card has the height it had.
            frames.mode = 'held'
            yield* Effect.promise(() => page.getByRole('button', { name: 'Close full screen' }).click())
            yield* takesHeight(page, cardFrame, planHeight)
            assert.isAbove(frames.waiting.length, 0, 'the document of the frame had not arrived yet')
            release()
            yield* says(page, cardFrame, drawnLine)

            // The height arrives late: the text a reader looks at stays put, above the card and below it.
            for (const [name, text, block] of [
              ['above', 'Earlier paragraph 40 of the story.', 'end'],
              ['below', 'Later paragraph 4 of the story.', 'start'],
            ] as const) {
              frames.mode = 'held'
              yield* visit(planned)
              yield* reach(cardFrame)
              yield* Effect.promise(() =>
                page
                  .getByText(text, { exact: true })
                  .last()
                  .evaluate((element, place) => element.scrollIntoView({ block: place }), block),
              )
              yield* settled(page)
              const before = { top: yield* topOf(page, text), frame: yield* heightOf(page, cardFrame) }
              assert.strictEqual(before.frame, 360, `${name}: the frame has not heard its height`)
              release()
              yield* takesHeight(page, cardFrame, planHeight)
              yield* settled(page)
              const moved = Math.abs((yield* topOf(page, text)) - before.top)
              yield* Effect.logInfo(`${viewport.name}, reader ${name} the card: the text moved ${moved} px`)
              assert.isAtMost(moved, 2, `${name}: the text being read stays put`)
            }

            // A page taller than the limit scrolls inside its frame.
            yield* visit(long)
            yield* see(cardFrame)
            yield* says(page, cardFrame, drawnLine)
            yield* takesHeight(page, cardFrame, 360)
            yield* Effect.promise(() => page.locator(cardFrame).first().hover())
            yield* wheel(page, viewport, { by: 400, within: cardFrame })
            yield* Effect.promise(() =>
              page
                .locator(cardFrame)
                .first()
                .contentFrame()
                .locator('h1')
                .evaluate(
                  title =>
                    new Promise<void>(resolve => {
                      const look = () => (title.getBoundingClientRect().top < -100 ? resolve() : requestAnimationFrame(look))
                      look()
                    }),
                ),
            )
            yield* shoot('long-card')

            // Deliverables: one page, then its neighbour in the same frame.
            yield* visit(two)
            // The palette's key is heard once the page has drawn its thread.
            yield* Effect.promise(() => page.getByText('Later paragraph 40 of the story.', { exact: true }).last().waitFor({ timeout: 30_000 }))
            yield* paletteRow({ page, query: 'Open Deliverables', value: 'action:panel.open:deliverables' })
            // Every file of the installation may be listed: the short page and the long one next to it are found by name.
            const rows = page.locator('[data-artifact]')
            yield* Effect.promise(() => rows.filter({ hasText: 'plan.html' }).first().waitFor({ timeout: 20_000 }))
            const names = (yield* Effect.promise(() => rows.allInnerTexts())).map(text => /\w+\.html/u.exec(text)?.[0] ?? '')
            yield* Effect.logInfo(`${viewport.name}: Deliverables lists ${names.join(', ')}`)
            const from = names.findIndex((name, index) => name === 'plan.html' && [names[index - 1], names[index + 1]].includes('long.html'))
            assert.isAtLeast(from, 0, 'the two pages of one ask are listed side by side')
            yield* Effect.promise(() => rows.nth(from).locator('[data-deliverable-open]').click())
            yield* Effect.promise(() => page.locator(previewFrame).waitFor({ timeout: 20_000 }))
            yield* shoot('deliverables')
            yield* says(page, previewFrame, drawnLine)
            yield* shoot('deliverables')
            yield* Effect.promise(() => page.keyboard.press(names[from + 1] === 'long.html' ? 'ArrowRight' : 'ArrowLeft'))
            yield* Effect.promise(() => page.locator(previewFrame).contentFrame().locator('h1', { hasText: 'Long report' }).waitFor({ timeout: 20_000 }))
            yield* says(page, previewFrame, drawnLine)

            // The question above the composer.
            yield* visit(asked)
            yield* Effect.promise(() => page.locator(questionFrame).first().waitFor({ timeout: 30_000 }))
            yield* says(page, questionFrame, drawnLine)
            yield* takesHeight(page, questionFrame, planHeight)
            yield* shoot('question')
            assert.deepStrictEqual(refused, [], 'the browser refused nothing of a page that asks for nothing')

            // A page whose script fails, and a page whose frame document never arrives: the text is there to read.
            yield* visit(failing)
            yield* see(cardFrame)
            yield* says(page, cardFrame, 'not drawn')
            yield* takesHeight(page, cardFrame, planHeight)
            yield* shoot('script-fails')
            frames.mode = 'refused'
            yield* visit(planned)
            yield* see(cardFrame)
            yield* says(page, cardFrame, 'not drawn')
            yield* shoot('no-frame-document')
            frames.mode = 'served'

            // A page that tries to get out gets nothing, and the app stays where it was.
            yield* visit(pried)
            yield* see(cardFrame)
            yield* says(page, cardFrame, 'network')
            const got = yield* Effect.promise(() => page.locator(cardFrame).first().contentFrame().locator('#drawn').innerText())
            yield* Effect.logInfo(`${viewport.name}: ${got}`)
            const answers = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))(got)
            assert.strictEqual(Object.keys(answers).length, 12, 'every attempt answered')
            assert.deepStrictEqual(
              Object.entries(answers).filter(([, answer]) => answer !== 'kept in'),
              [],
            )
            yield* shoot('prying')
            assert.deepStrictEqual(placeOf(page), { origin, thread: pried })
            assert.strictEqual(page.context().pages().length, 1, 'no window was opened')
            const leaveRefused = page.waitForEvent('console', { predicate: message => message.text().includes('outside.example'), timeout: 30_000 })
            yield* visit(left)
            yield* see(cardFrame)
            yield* Effect.promise(() => leaveRefused)
            assert.deepStrictEqual(placeOf(page), { origin, thread: left })
            assert.deepStrictEqual(reached, [], 'nothing left for another address')
          }
          assert.deepStrictEqual(pageErrors.filter(isFault), [])
        }).pipe(Effect.scoped),
      240_000,
    )
  })
})
