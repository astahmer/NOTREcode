import { assert, describe, it } from '@effect/vitest'
import { desktop, openRowMenu, phone, platform, seeCount, seeText } from '@notrecode/web-testing'
import { NeedsBrowser, openLive } from '@notrecode/web-testing/live'
import { Effect, Exit, Fiber, Scope } from 'effect'
import type { PageSocket } from '../src/live/sockets.ts'

/**
 * The page a test draws in its own process, over a page of plain markup: what counts as seen and pressed, what it
 * refuses to answer, and what of the machine a session can reach. `apps/web/test/live-page.effect.test.ts` drives the app.
 */

const markup = `
  <output id="connection" data-status="connected">connected</output>
  <button id="add">Add</button><ul id="list"></ul>
  <button id="off" disabled>Off</button>
  <button id="under" hidden>Under</button>
  <dialog id="sheet" popover="manual"><button id="in-sheet">In the sheet</button></dialog>
  <div id="menu" popover="auto"><button role="menuitem">Rename</button></div>
  <dialog id="ask"><button id="yes">Yes</button></dialog>
  <aside id="drawer" role="dialog" aria-label="More"><button>Close</button></aside>
  <div id="row"><span data-part="row-title">Row</span></div><div id="thread-row-menu"></div>
  <input id="name" aria-label="Name"><textarea id="note"></textarea>`

let connected: (url: string) => PageSocket

const page = openLive({
  undrawn: '#drawer:not([data-open])',
  server: () => Effect.succeed({ wsUrl: 'ws://127.0.0.1:9', token: 'test' }),
  mount: async ({ container, connect }) => {
    connected = url => connect(url, [])
    container.innerHTML = markup
    container.querySelector('#add')?.addEventListener('click', () => container.querySelector('#list')?.insertAdjacentHTML('beforeend', '<li>One</li>'))

    return async () => undefined
  },
})
const opened = page('[]').pipe(Effect.flatMap(session => session.open(desktop).pipe(Effect.map(drawn => ({ ...session, page: drawn })))))
const node = (id: string) => {
  const found = document.getElementById(id)
  if (found === null) throw new Error(`the markup has no #${id}`)
  return found
}
const failure = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: String }).pipe(Effect.flip)
const soon = { timeout: 20 }

describe('a page drawn in the test process', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect('presses what a person can press, and says why it cannot press the rest', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        yield* Effect.promise(() => page.getByRole('button', { name: 'Add' }).click())
        yield* seeText(page, '#list', 'One')

        assert.include(yield* failure(() => page.locator('#off').click(soon)), 'not enabled')
        assert.include(yield* failure(() => page.locator('#under').click(soon)), 'not visible')
        assert.include(yield* failure(() => page.locator('button').click(soon)), 'strict mode violation')
        assert.include(yield* failure(() => page.locator('#gone').click(soon)), 'no element matches')

        const ask = node('ask')
        if (ask instanceof HTMLDialogElement) ask.showModal()
        assert.include(yield* failure(() => page.locator('#add').click(soon)), 'behind an open dialog')
        yield* Effect.promise(() => page.keyboard.press('Escape'))
        yield* Effect.promise(() => page.locator('#add').click())
        assert.strictEqual(yield* Effect.promise(() => page.locator('#list li').count()), 2)
      }).pipe(Effect.scoped),
    )

    it.effect('sees a popover only while it is open, a dialog shown as one too', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        const rename = page.getByRole('menuitem', { name: 'Rename' })
        assert.strictEqual(yield* Effect.promise(() => rename.count()), 0)
        assert.isFalse(yield* Effect.promise(() => page.locator('#in-sheet').isVisible()))

        node('sheet').showPopover()
        assert.isTrue(yield* Effect.promise(() => page.locator('#in-sheet').isVisible()))
        node('menu').showPopover()
        assert.strictEqual(yield* Effect.promise(() => rename.count()), 1)
        assert.strictEqual(yield* Effect.promise(() => page.locator('#menu:popover-open').count()), 1)

        // A press outside closes the menu and leaves the sheet, which only its own button closes.
        yield* Effect.promise(() => page.locator('#in-sheet').click())
        assert.strictEqual(yield* Effect.promise(() => rename.count()), 0)
        assert.isTrue(yield* Effect.promise(() => page.locator('#in-sheet').isVisible()))
      }).pipe(Effect.scoped),
    )

    it.effect('leaves out what the app says its stylesheet hides', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        assert.strictEqual(yield* Effect.promise(() => page.getByRole('dialog', { name: 'More' }).count()), 0)
        node('drawer').toggleAttribute('data-open', true)
        assert.strictEqual(yield* Effect.promise(() => page.getByRole('dialog', { name: 'More' }).count()), 1)
      }).pipe(Effect.scoped),
    )

    it.effect('holds a finger on a phone row until its menu is there, then lifts it', () =>
      Effect.gen(function* () {
        const page = yield* (yield* opened).open(phone)
        const heard: Array<string> = []
        const hear = (event: Event) => {
          heard.push(`${event.type} ${event instanceof PointerEvent ? event.pointerType : 'no pointer'}`)
          if (event.type === 'pointerdown') node('thread-row-menu').innerHTML = '<button data-row-menu-item>Pin</button>'
        }
        for (const type of ['pointerdown', 'pointerup', 'click']) node('row').addEventListener(type, hear)
        yield* openRowMenu(page, page.locator('#row'))
        assert.deepStrictEqual(heard, ['pointerdown touch', 'pointerup touch'])
      }).pipe(Effect.scoped),
    )

    it.effect('waits for a number of matches, and picks one by its place', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        yield* seeCount(page, '#list li', 0)
        const two = yield* Effect.forkChild(seeCount(page, '#list li', 2), { startImmediately: true })
        node('list').innerHTML = '<li>One</li><li>Two</li>'
        yield* Fiber.join(two)
        assert.strictEqual(yield* Effect.promise(() => page.locator('#list li >> nth=1').innerText()), 'Two')
        // One too many is no match either: the wait ends once it is gone.
        node('list').insertAdjacentHTML('beforeend', '<li>Three</li>')
        const again = yield* Effect.forkChild(seeCount(page, '#list li', 2), { startImmediately: true })
        node('list').lastElementChild?.remove()
        yield* Fiber.join(again)
        assert.strictEqual(yield* Effect.promise(() => page.locator('#list li').count()), 2)
        assert.strictEqual(yield* Effect.promise(() => page.locator('#list li').nth(0).innerText()), 'One')
      }).pipe(Effect.scoped),
    )

    it.effect('hands a test the page’s connection: its frames heard, answered in the server’s place, and cut', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        const heard: Array<string> = []
        yield* Effect.promise(() =>
          page.routeWebSocket('ws://127.0.0.1:9', route => {
            route.onMessage(data => {
              heard.push(`test: ${String(data)}`)
              if (data === 'bye') void route.close({ code: 1012, reason: 'restart' })
              else route.send('answer')
            })
          }),
        )
        const socket = connected('ws://127.0.0.1:9')
        const told = (name: string) => Effect.callback<Event>(resume => socket.addEventListener(name, event => resume(Effect.succeed(event)), { once: true }))

        yield* told('open')
        assert.strictEqual(socket.readyState, 1)
        const answer = yield* Effect.forkChild(told('message'), { startImmediately: true })
        socket.send('ask')
        assert.propertyVal(yield* Fiber.join(answer), 'data', 'answer')
        const cut = yield* Effect.forkChild(told('close'), { startImmediately: true })
        socket.send('bye')
        assert.propertyVal(yield* Fiber.join(cut), 'code', 1012)
        assert.strictEqual(socket.readyState, 3)
        assert.deepStrictEqual(heard, ['test: ask', 'test: bye'])
      }).pipe(Effect.scoped),
    )

    it.effect('waits as long as it may when a test names no limit of its own', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        const late = yield* Effect.forkChild(
          Effect.promise(() => page.locator('#list li').waitFor({ state: 'attached', timeout: 0 })),
          { startImmediately: true },
        )
        node('list').innerHTML = '<li>Late</li>'
        yield* Fiber.join(late)
        assert.strictEqual(yield* Effect.promise(() => page.locator('#list').innerText()), 'Late')
      }).pipe(Effect.scoped),
    )

    it.effect('goes forward past an entry whose address was replaced', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        const { history } = globalThis
        history.pushState(null, '', '/one')
        history.pushState(null, '', '/two')
        yield* Effect.promise(() => page.goBack())
        history.replaceState(null, '', '/one?changed')
        yield* Effect.promise(() => page.goForward())
        assert.include(page.url(), '/two')
      }).pipe(Effect.scoped),
    )

    it.effect('draws the page again when the page loads an address itself', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        const { location } = globalThis
        const add = page.locator('#add')
        for (const [leave, at] of [
          [() => location.assign('/assigned'), '/assigned'],
          [() => location.replace('/replaced?x=1'), '/replaced?x=1'],
          [() => (location.href = '/set'), '/set'],
          [() => location.reload(), '/set'],
        ] as const) {
          yield* Effect.promise(() => add.click())
          assert.strictEqual(yield* Effect.promise(() => page.locator('#list li').count()), 1)
          node('add').addEventListener('click', leave)
          yield* Effect.promise(() => add.click())
          assert.strictEqual(location.pathname + location.search, at)
          assert.strictEqual(yield* Effect.promise(() => page.locator('#list li').count()), 0)
        }
        yield* Effect.promise(() => add.click())
        location.assign('/set#part')
        assert.strictEqual(location.hash, '#part')
        assert.strictEqual(yield* Effect.promise(() => page.locator('#list li').count()), 1)
        assert.include(yield* failure(async () => location.assign('https://example.com/')), 'NeedsBrowser: a load of')
      }).pipe(Effect.scoped),
    )

    it.effect('types where the focus is, one key at a time', () =>
      Effect.gen(function* () {
        const { page } = yield* opened
        const heard: Array<string> = []
        node('name').addEventListener('keydown', event => heard.push(event.key))
        yield* Effect.promise(() => page.getByLabel('Name').pressSequentially('ab'))
        yield* Effect.promise(() => page.keyboard.press('Backspace'))
        assert.strictEqual(yield* Effect.promise(() => page.locator('#name').inputValue()), 'a')
        assert.deepStrictEqual(heard, ['a', 'b', 'Backspace'])

        yield* Effect.promise(() => page.keyboard.press('Tab'))
        yield* Effect.promise(() => page.keyboard.type('one\ntwo'))
        assert.strictEqual(yield* Effect.promise(() => page.locator('#note').inputValue()), 'one\ntwo')
      }).pipe(Effect.scoped),
    )

    it.effect('refuses what only a browser can prove', () =>
      Effect.gen(function* () {
        const session = yield* opened
        const { page } = session
        const add = page.locator('#add')
        for (const [asked, ask] of [
          ['locator.boundingBox', () => add.boundingBox()],
          ['getBoundingClientRect', () => add.evaluate(element => element.getBoundingClientRect().width)],
          ['getComputedStyle', () => page.evaluate(() => getComputedStyle(document.body).color)],
          ['offsetWidth', () => page.waitForFunction(() => document.body.offsetWidth > 0)],
          ['mouse.move(40, 40)', () => page.mouse.move(40, 40)],
          ['page.screenshot', () => page.screenshot()],
          ['page.context().newPage', async () => page.context().newPage()],
          ['a load of', () => page.goto('https://example.com/')],
        ] as const)
          assert.include(
            yield* failure(async () => {
              await ask()
            }),
            `NeedsBrowser: ${asked}`,
          )
        yield* session.open(desktop)
        assert.include(yield* failure(() => add.count()), new NeedsBrowser('a page used after it was closed').asked)
      }).pipe(Effect.scoped),
    )

    it.effect('keeps the page on this machine, and gives the process its own environment back', () =>
      Effect.gen(function* () {
        const { process } = globalThis
        process.env.LIVE_TEST_ACCOUNT_KEY = 'of the person running the tests'
        const home = process.env.HOME
        const scope = yield* Scope.make()
        const session = yield* opened.pipe(Scope.provide(scope))

        assert.isUndefined(process.env.LIVE_TEST_ACCOUNT_KEY)
        assert.notStrictEqual(process.env.HOME, home)
        assert.include(yield* failure(() => fetch('https://example.com/catalog.json')), 'a live page is offline')
        globalThis.localStorage.setItem('choice', 'kept')
        yield* session.open(desktop).pipe(Scope.provide(scope))
        assert.isNull(globalThis.localStorage.getItem('choice'))

        yield* Scope.close(scope, Exit.void)
        assert.strictEqual(process.env.LIVE_TEST_ACCOUNT_KEY, 'of the person running the tests')
        assert.strictEqual(process.env.HOME, home)
        delete process.env.LIVE_TEST_ACCOUNT_KEY
      }),
    )
  })
})
