import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { makeNodeHttpServer } from '@notrecode/transport'
import type { Page } from '@playwright/test'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Path, Schedule, Schema, Stream } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { openSession, pairedTools, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { ordersControls, ordersPage } from './orders-page.ts'

/**
 * The Browser panel on the running app: a person opens a thread's browser from the panel, sees the page a local server
 * serves, and uses it with their pointer or finger and their keys, at a desk and on a phone, in light and in dark. The
 * page, the sidecar and its Chromium are real; what the person did is read back from the page's own title.
 *
 * Closing is the panel's own two presses, and what it leaves is checked as the plugin's other system tests check it: the
 * sidecar this session started is gone and its profile directory removed.
 *
 * The two light cells are the committed pair (`NOTRECODE_SCREENSHOTS=1` refreshes them). What this does not prove: a
 * browser on a remote host, a real phone's own keyboard, or anything off loopback.
 */

/**
 * The app's offline worker claims the page about a second after it loads, and the chunks of the thread that are on their
 * way then fail with `net::ERR_FAILED` (plans/17, RED9). These tests hold for every page error, and claim nothing about it.
 */
const withoutWorker = { serviceWorkers: 'block' } as const

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true },
]

/** The pair `plugins/agent-browser/features.json` names: the matched light cells, one per width. */
const captureNames = ['thread-browser', 'browser-address', 'browser-device'].flatMap(name => [`${name}-desktop.webp`, `${name}-phone.webp`])
/** How the files of one cell end: only the matched light cells are committed, so the dark ones write nothing. */
const captureOf = (cell: string) => (cell === 'desktop-light' ? 'desktop.png' : cell === 'phone-light' ? 'phone.png' : undefined)

const turns = [{ text: ['Noted.'] }]

const panel = '#browser-panel'
const picture = `${panel} [data-browser-frame]`
const addressBar = `${panel} #browser-address`

/** A page to be on while another is looked for, plain to tell from it. */
const guidePage = `<!doctype html><html lang="en"><meta charset="utf-8"><title>The guide</title><style>
body{margin:24px;max-width:560px;font:16px/1.5 system-ui;color:#1f2328}h1{margin:0 0 4px;font-size:26px}h2{margin:24px 0 4px;font-size:18px}p{margin:0}.lead{color:#59636e}
</style><h1>The guide</h1><p class="lead">How we open and close the shop.</p>
<h2>In the morning</h2><p>Switch the grinder on first, then weigh two shots and throw them away.</p>
<h2>At noon</h2><p>Count the beans. Under two kilos, order more before three o’clock.</p>
<h2>In the evening</h2><p>Clean the machine, note the takings, and lock the back door.</p>`

/** A site with a page per address, and a search that says what it was asked for. */
const site = (url: string) => {
  const { pathname, searchParams } = new URL(url, 'http://localhost')
  if (pathname === '/orders') return ordersPage
  if (pathname === '/guide') return guidePage

  const title = `Found: ${searchParams.get('q')}`
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><body style="margin:24px;font:16px/1.4 system-ui"><h1>${title}</h1>`
}

/** The page served on loopback for this run. Nothing leaves this machine. */
const servePage = (html: (url: string) => string) =>
  Effect.gen(function* () {
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(
      Effect.map(HttpServerRequest.HttpServerRequest, ({ url }) =>
        HttpServerResponse.text(html(url), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }),
      ),
    )

    return HttpServer.formatAddress(server.address)
  })

const Tabs = Schema.fromJsonString(Schema.Struct({ tabs: Schema.Array(Schema.Struct({ title: Schema.String })) }))

/** One process this machine runs: its id, its parent's and its whole command line. */
interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly args: string
}

/**
 * The processes this machine runs, as `ps` prints them: `pid`, its parent and the whole command line (`-ww`, so the
 * arguments are never truncated). Linux and macOS both answer this shape.
 */
const processes = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make('ps', ['-eww', '-o', 'pid=,ppid=,args=']))
  const [code, out] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })

  assert.strictEqual(Number(code), 0, '`ps` answers, so the sidecar and its profile can be checked')
  return out.split('\n').flatMap((line): ReadonlyArray<ProcessRow> => {
    const groups = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<args>.*)$/u.exec(line)?.groups
    return groups?.pid === undefined || groups.ppid === undefined || groups.args === undefined
      ? []
      : [{ pid: Number(groups.pid), ppid: Number(groups.ppid), args: groups.args }]
  })
})

/** The browser sidecar this session started: its pid and the profile directory it was given. */
interface Sidecar {
  readonly pid: number
  readonly profileDir: string
}

/**
 * The sidecars of this session: children of this session's dev process (the one whose command line carries the scratch
 * home) whose own command line is the sidecar. Another test's sidecar belongs to another dev process, so it never matches
 * here, and the profile directory is the one this thread's Chromium was given.
 */
const sidecarsOf = (home: string) =>
  Effect.map(processes, rows => {
    const devPids = rows.flatMap(row => (row.args.includes(home) ? [row.pid] : []))
    return rows.flatMap((row): ReadonlyArray<Sidecar> => {
      if (!devPids.includes(row.ppid) || !row.args.includes('sidecar.ts')) return []
      const profileDir = row.args.split(/\s+/u).find(token => token.includes('notrecode-browser-'))
      return profileDir === undefined ? [] : [{ pid: row.pid, profileDir }]
    })
  })

/** The panel of one thread, with its live view answered and no browser yet. */
const openPanel = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    const tools = yield* pairedTools(page, viewport)
    const answered = yield* tools.call('page.layout.open', { kind: 'agent-browser', params: { threadId } })
    assert.isFalse(answered.isError, `page.layout.open opened the panel kind: ${JSON.stringify(answered.content)}`)
    yield* seeVisible(page, `${panel}[data-browser-state="blank"]`, 90_000)
    // The pairing is the test's own way in; put away, the pictures show what a person has.
    yield* Effect.promise(() => page.locator('[data-webmcp-pairing] button').last().click())
  })

/** The page's own width readout: an element wider than the viewport is the only thing that scrolls a phone sideways. */
const documentWidths = (page: Page) =>
  Effect.promise(() => page.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth })))

/** Presses a place of the page on its picture: a click at a desk, a tap on a phone. */
const press = (page: Page, viewport: Viewport, at: { readonly x: number; readonly y: number }) =>
  Effect.promise(async () => {
    const canvas = page.locator(picture)
    const box = await canvas.boundingBox()
    const [width = 0, height = 0] = ((await canvas.getAttribute('data-browser-frame')) ?? '').split('x').map(Number)
    if (box === null || width === 0 || height === 0) throw new Error('the page has no picture to press')
    const [x, y] = [box.x + (at.x / width) * box.width, box.y + (at.y / height) * box.height]
    await (viewport.touch === true ? page.touchscreen.tap(x, y) : page.mouse.click(x, y))
  })

/** How many colors the canvas holds: the first picture can be the empty page the browser had before the load painted. */
const colorsDrawn = (page: Page) =>
  Effect.promise(() =>
    page.locator(picture).evaluate(node => {
      if (!(node instanceof HTMLCanvasElement)) return 0
      const pixels = node.getContext('2d')?.getImageData(0, 0, node.width, node.height).data ?? new Uint8ClampedArray()
      const colors = new Set<number>()
      for (let at = 0; at < pixels.length; at += 4) colors.add(((pixels[at] ?? 0) << 16) | ((pixels[at + 1] ?? 0) << 8) | (pixels[at + 2] ?? 0))
      return colors.size
    }),
  )

describe('the thread browser panel on the running app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    // The committed pair is what the catalog names: a run that cannot find one says which name is missing, so a renamed
    // or unwritten capture is a red test rather than a features.json pointing at nothing.
    it.effect('keeps both named captures of the thread browser panel', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const artifacts = path.resolve(import.meta.dirname, '..', 'artifacts')
        for (const name of captureNames) {
          const file = path.join(artifacts, name)
          assert.isTrue(
            yield* fs.exists(file),
            `${name} is missing: capture it with NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run plugins/agent-browser/test/thread-browser-panel.system.test.ts`,
          )
        }
      }),
    )

    it.effect(
      'opens a local page from the panel, takes the clicks and keys of a person on it, gives it the size of a phone, and leaves no sidecar behind, in all four cells',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const origin = yield* servePage(() => ordersPage)
          const { paths, open, pageErrors, home } = yield* openSession(
            JSON.stringify(variants.flatMap(() => turns)),
            // `agent-browser` is off by default: it is a process and machine time an installation chooses to spend.
            // The sidecars are found through the dev process whose command line names this home, so it has a process of its own.
            { env: { NOTRECODE_WEB_ENABLE: 'agent-browser' }, server: 'own', artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') },
          )

          for (const viewport of variants) {
            const page = yield* open(viewport, withoutWorker)
            const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            assert.isNotNull(server, 'the page carries its transport URL')
            assert.isNotNull(token, 'the page carries its token')
            // The app's own door, as the page's connection calls it: fixtures are operations, never simulated input.
            const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })

            const created = yield* call('threads.create', { title: 'Search in the orders page' })
            const threadId = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(created).id
            const title = (wanted: string) =>
              call('browser.tabs', { threadId }).pipe(
                Effect.map(answer => Schema.decodeUnknownSync(Tabs)(answer).tabs[0]?.title),
                Effect.repeat({ until: seen => seen === wanted, schedule: Schedule.spaced('50 millis') }),
                Effect.timeout('20 seconds'),
              )

            yield* openPanel(page, viewport, threadId)
            assert.deepStrictEqual(yield* sidecarsOf(home), [], 'opening the panel starts no browser')

            // The address as a person types it, without its scheme.
            yield* Effect.promise(() => page.locator(addressBar).fill(origin.replace('http://', '')))
            yield* Effect.promise(() => page.locator(addressBar).press('Enter'))
            yield* seeVisible(page, `${panel}[data-browser-state="live"]`, 60_000)
            yield* seeVisible(page, picture, 60_000)
            assert.strictEqual(yield* Effect.promise(() => page.locator(addressBar).inputValue()), `${origin}/`)
            yield* colorsDrawn(page).pipe(Effect.repeat({ until: colors => colors > 8, schedule: Schedule.spaced('50 millis') }), Effect.timeout('20 seconds'))

            const opened = yield* sidecarsOf(home)
            assert.lengthOf(opened, 1, 'one browser sidecar for this session')
            const [sidecar] = opened

            // The page is laid out for the panel, so its text is as large as the app's own.
            const stage = yield* Effect.promise(() => page.locator('[data-browser-page]').boundingBox())
            yield* seeVisible(page, `${panel} [data-browser-frame^="${Math.round(stage?.width ?? 0)}x"]`, 20_000)

            yield* press(page, viewport, ordersControls.add)
            yield* title('Orders: 7')
            yield* press(page, viewport, ordersControls.search)
            if (viewport.touch === true) yield* Effect.promise(() => page.locator('[data-browser-action="keyboard"]').click())
            yield* Effect.promise(() => page.keyboard.type('Ada'))
            yield* title('Orders: Ada')

            const widths = yield* documentWidths(page)
            if (viewport.width < 768) assert.isAtMost(widths.scroll, widths.client, `${viewport.name} does not scroll sideways with the page drawn`)

            const named = captureOf(viewport.name)
            if (named !== undefined) yield* paths.shoot(page, `thread-browser-${named}`)

            // A size of its own: the page is laid out for that phone, whatever the panel's width.
            yield* Effect.promise(() => page.locator('[data-browser-action="device"]').click())
            yield* seeVisible(page, `${panel} [data-browser-frame="390x844"]`, 20_000)
            yield* title('Orders: Ada')
            if (named !== undefined) yield* paths.shoot(page, `browser-device-${named}`)

            // Closing is in the More menu and asks once more; the question is the panel's own state, never a timer.
            yield* Effect.promise(() => page.locator('[data-browser-action="more"]').first().click())
            yield* Effect.promise(() => page.locator('[data-browser-action="close"]').first().click())
            yield* Effect.promise(() => page.locator('[data-browser-action="confirm-close"]').first().click())
            yield* seeVisible(page, `${panel}[data-browser-state="blank"]`, 60_000)
            assert.strictEqual(yield* Effect.promise(() => page.locator(picture).count()), 0, 'a closed browser has no picture to show')

            // Nothing outlives the panel, which says the browser is closed at once: its process ends and its profile
            // directory goes right after. One that stays fails here.
            yield* sidecarsOf(home).pipe(
              Effect.repeat({ until: left => left.length === 0, schedule: Schedule.spaced('50 millis') }),
              Effect.timeout('20 seconds'),
            )
            assert.strictEqual(yield* Effect.promise(() => page.locator(picture).count()), 0, 'no picture that was still on its way comes after')
            if (sidecar !== undefined)
              yield* fs
                .exists(sidecar.profileDir)
                .pipe(Effect.repeat({ until: exists => !exists, schedule: Schedule.spaced('50 millis') }), Effect.timeout('20 seconds'))

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // Boots Vite and the kernel, then four cells of a real sidecar Chromium, a panel open, a capture and a close each:
      // the first cell waits for Vite to transform the plugin island.
      300_000,
    )

    it.effect(
      'offers the pages this person saw while they type an address, opens the one they pick, and looks up words that are no address',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const origin = yield* servePage(site)
          const { paths, open, pageErrors, invoke } = yield* openSession(JSON.stringify([]), {
            env: { NOTRECODE_WEB_ENABLE: 'agent-browser' },
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* invoke('config.set', { key: 'agent-browser.searchUrl', value: `${origin}/find?q=%s` })
          // The panel shows JPEGs here, as it does over plain http from another machine; the test before this one has the video.
          yield* invoke('config.set', { key: 'agent-browser.video', value: false })

          for (const viewport of variants.filter(({ colorScheme }) => colorScheme === 'light')) {
            const page = yield* open(viewport, withoutWorker)
            const created = yield* invoke('threads.create', { title: 'Search in the orders page' })
            const threadId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(created).id
            const field = page.locator(addressBar)
            const offered = page.locator(`${panel} [data-browser-suggestion="page"]`)
            const says = (url: string) => seeVisible(page, `${addressBar}[data-browser-url="${url}"]`, 60_000)
            const go = (typed: string) => Effect.promise(() => field.fill(typed).then(() => field.press('Enter')))

            yield* openPanel(page, viewport, threadId)
            yield* go(`${origin.replace('http://', '')}/orders`)
            yield* says(`${origin}/orders`)
            yield* go(`${origin}/guide`)
            yield* says(`${origin}/guide`)
            yield* seeVisible(page, `${picture}[data-browser-codec="jpeg"]`, 60_000)

            // The page in front is not offered: they are on it.
            yield* Effect.promise(() => field.click().then(() => page.keyboard.type('ord')))
            yield* Effect.promise(() => offered.first().waitFor({ state: 'visible' }))
            assert.deepStrictEqual(yield* Effect.promise(() => offered.allInnerTexts()), [`Orders\n${origin.replace('http://', '')}/orders`])
            const named = viewport.touch === true ? 'browser-address-phone.png' : 'browser-address-desktop.png'
            yield* paths.shoot(page, named)
            const widths = yield* documentWidths(page)
            assert.isAtMost(widths.scroll, widths.client, `${viewport.name} does not scroll sideways with the list open`)
            const veil = yield* Effect.promise(() =>
              page.locator(`${panel} :popover-open`).evaluate(list => getComputedStyle(list, '::backdrop').backdropFilter),
            )
            assert.strictEqual(veil, 'none', 'what a person types stays readable behind the list')
            const row = yield* Effect.promise(() => offered.first().boundingBox())
            assert.isAtLeast(row?.height ?? 0, viewport.touch === true ? 44 : 24, 'a row is as tall as a finger needs')

            yield* Effect.promise(() =>
              viewport.touch === true ? offered.first().tap() : page.keyboard.press('ArrowDown').then(() => page.keyboard.press('Enter')),
            )
            yield* says(`${origin}/orders`)
            yield* Effect.promise(() => offered.first().waitFor({ state: 'hidden' }))

            // Enter does what is typed, with the list open and nothing picked in it.
            yield* Effect.promise(() => field.click().then(() => page.keyboard.type('flat white')))
            yield* seeVisible(page, `${panel} [data-browser-suggestion="search"]`, 20_000)
            yield* Effect.promise(() => page.keyboard.press('Enter'))
            yield* says(`${origin}/find?q=flat%20white`)

            // Safari can leave a closed list in its top layer, when an address is pasted and sent at once: it is not drawn there.
            const leftOpen = yield* Effect.promise(() =>
              page.locator(`${panel} [popover]:has([role="listbox"][aria-label="Suggestions"])`).evaluate(list => {
                if (!(list instanceof HTMLElement)) return undefined
                list.showPopover()
                const { height } = list.getBoundingClientRect()
                list.hidePopover()
                return height
              }),
            )
            assert.strictEqual(leftOpen, 0, 'a closed list covers nothing of the page')

            // Escape closes the list, and then gives the page's address back.
            yield* Effect.promise(() => field.click().then(() => page.keyboard.type('guide')))
            yield* Effect.promise(() => offered.first().waitFor({ state: 'visible' }))
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(() => page.locator(`${panel} [popover][data-ending-style]`).waitFor({ state: 'detached' }))
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            assert.strictEqual(yield* Effect.promise(() => field.inputValue()), `${origin}/find?q=flat%20white`)

            // The next person on this page starts with no list.
            yield* Effect.promise(() => page.locator('[data-browser-action="more"]').first().click())
            yield* Effect.promise(() => page.locator('[data-browser-action="forget"]').first().click())
            yield* Effect.promise(() => page.locator('[data-browser-action="confirm-forget"]').first().click())
            yield* Effect.promise(() => page.locator('[data-browser-confirm="forget"]').waitFor({ state: 'detached' }))
            yield* Effect.promise(() => field.click().then(() => page.keyboard.type('guide')))
            yield* seeVisible(page, `${panel} [data-browser-suggestion="search"]`, 20_000)
            assert.strictEqual(yield* Effect.promise(() => offered.count()), 0)
            yield* invoke('browser.close', { threadId })
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // Two cells of a real sidecar Chromium with five page loads each, behind the session's own boot.
      180_000,
    )
  })
})
