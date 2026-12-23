import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { makeNodeHttpServer } from '@notrecode/transport'
import type { Page } from '@playwright/test'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { openSession, pairedTools, platform, seeVisible, text, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The thread browser panel on the running app (work order NN5): the existing panel draws the frame a real browser
 * captured, for the thread it belongs to, at a desk and on a phone, in light and in dark — proven against the real
 * loopback sidecar, not against a scene.
 *
 * The panel is not modified by this proof and nothing is simulated into it. The installation is a scratch dev session
 * with `agent-browser` enabled; the owner creates one thread through the app's own door (`threads.create`), navigates
 * that thread's browser to the plugin's own fixture served on loopback (`browser.navigate`, loopback only, so no person
 * is asked to approve leaving this machine), and opens one instance of the existing panel kind with that thread's params
 * through the page's typed `page.layout.open` action. The frame the panel then draws is the sidecar's own PNG: the img's
 * `src` decodes to a PNG (its data URL carries the format's signature), the browser reports a positive natural width,
 * and the panel names the thread it is showing.
 *
 * Closing is the panel's own two-press control, and what it leaves is checked the way the plugin's own system test checks
 * it: the sidecar process this session started is gone and the profile directory it was given is removed, so no process
 * and no profile outlive the panel. The panel then draws its closed state and no frame, and nothing on it would capture
 * again — a later `browser.snapshot` would open a new browser, so this test never calls one: it pins the panel's refusal,
 * which is what a person sees.
 *
 * Four cells, light and dark at 1280×800 and 390×844, as the desktop and phone rule wants. The two matched light cells
 * are the committed pair (`NOTRECODE_SCREENSHOTS=1` refreshes them); the four cells' measurements are recorded in
 * `apps/web/artifacts/thread-browser-evidence.md` next to the pair.
 *
 * What this does not prove: a browser on a remote host, a real phone's touch input, or anything off loopback. The
 * sidecar is not OS-sandboxed here either, which the plugin's plan still owes.
 */

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true },
]

/** The pair `plugins/agent-browser/features.json` names: the matched light cells, one per width. */
const captureNames = ['thread-browser-desktop.png', 'thread-browser-phone.png'] as const
/** The file one cell writes: only the matched light cells are committed, so the dark ones write nothing. */
const captureOf = (cell: string) => (cell === 'desktop-light' ? 'thread-browser-desktop.png' : cell === 'phone-light' ? 'thread-browser-phone.png' : undefined)

const turns = [{ text: ['Noted.'] }]

const panel = '#browser-panel'
/** The panel with its first read settled: `live` once `browser.snapshot` and `browser.screenshot` answered. */
const livePanel = `${panel}[data-browser-state="live"]`
const frameImage = '[data-browser-frame]'
/** The panel's heading: the thread's title, read through `threads.get`. */
const threadHeading = `${panel} [data-panel-title]`
/** A PNG's base64 data URL always starts with the signature's own prefix: the image decodes to a PNG, not a placeholder. */
const pngDataUrlPrefix = 'data:image/png;base64,iVBORw0KGgo'

/** The fixture the sidecar is pointed at: the plugin's own page, never a real site and never an account's page. */
const fixtureFile = new URL('../../../plugins/agent-browser/test/fixture/index.html', import.meta.url)

/**
 * The fixture served on loopback for this run: `http://127.0.0.1:<port>` with the plugin's page on every path. Nothing
 * leaves this machine, so `browser.navigate` has no off-host decision to hand to a person.
 */
const serveFixture = (html: string) =>
  Effect.gen(function* () {
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(
      Effect.map(HttpServerRequest.HttpServerRequest, () =>
        HttpServerResponse.text(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }),
      ),
    )

    return HttpServer.formatAddress(server.address)
  })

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

/** The thread's own browser: one instance of the existing panel, opened with that thread's params. */
const openPanel = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    const tools = yield* pairedTools(page, viewport)
    const answered = yield* tools.call('page.layout.open', { kind: 'agent-browser', params: { threadId } })
    assert.isFalse(answered.isError, `page.layout.open opened the panel kind: ${JSON.stringify(answered.content)}`)
    yield* seeVisible(page, livePanel, 90_000)
  })

/** The page's own width readout: an element wider than the viewport is the only thing that scrolls a phone sideways. */
const documentWidths = (page: Page) =>
  Effect.promise(() => page.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth })))

/** What the panel shows about its frame: the thread title it is headed with, the URL, and the image's own decoded size. */
const frameOf = (page: Page) =>
  Effect.promise(async () => {
    const image = page.locator(frameImage).first()
    const src = await image.getAttribute('src')
    const box = await image.boundingBox()
    const natural = await image.evaluate((node: HTMLImageElement) => ({ width: node.naturalWidth, height: node.naturalHeight }))
    const measured = await page.locator(panel).evaluate(node => {
      // The panel's box is transparent: the theme it was drawn in shows in its text color, not its background.
      return { color: getComputedStyle(node).color }
    })
    return {
      thread: await page.locator(threadHeading).first().innerText(),
      url: await page.locator('[data-browser-url]').first().innerText(),
      src: src ?? '',
      natural,
      boxWidth: Math.round(box?.width ?? 0),
      measured,
    }
  })

/** One cell's measurements: what the evidence log records for the four cells this run compared. */
interface Cell {
  readonly cell: string
  readonly url: string
  readonly natural: { readonly width: number; readonly height: number }
  readonly boxWidth: number
  /** The panel's own text color: the theme it was drawn in, which the panel's transparent background cannot say. */
  readonly color: string
  /** The page's width readout before this panel opened and after it drew, so the panel's own share is attributable. */
  readonly before: { readonly client: number; readonly scroll: number }
  readonly after: { readonly client: number; readonly scroll: number }
}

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
      'shows the frame a real loopback browser captured in all four light and dark cells, and leaves no sidecar behind',
      () => {
        const cells = new Array<Cell>()
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const html = yield* fs.readFileString(yield* path.fromFileUrl(fixtureFile))
          const fixture = yield* serveFixture(html)
          const { paths, open, pageErrors, home } = yield* openSession(
            JSON.stringify(variants.flatMap(() => turns)),
            // `agent-browser` is off by default: it is a process and machine time an installation chooses to spend.
            // The sidecars are found through the dev process whose command line names this home, so it has a process of its own.
            { env: { NOTRECODE_WEB_ENABLE: 'agent-browser' }, server: 'own', artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') },
          )

          for (const viewport of variants) {
            const page = yield* open(viewport)
            const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            assert.isNotNull(server, 'the page carries its transport URL')
            assert.isNotNull(token, 'the page carries its token')
            // The app's own door, as the page's connection calls it: fixtures are operations, never simulated input.
            const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })

            const title = `Browser proof ${viewport.name}`
            const created = yield* call('threads.create', { title })
            const threadId = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(created).id
            yield* call('browser.navigate', { threadId, url: `${fixture}/` })

            // The sidecar exists before the panel draws: the profile it was given is what the close must remove.
            const opened = yield* sidecarsOf(home)
            assert.lengthOf(opened, 1, `one browser sidecar for this session (${opened.map(each => String(each.pid)).join(', ')})`)
            const sidecar = opened[0]
            assert.isDefined(sidecar, 'the sidecar this cell started is the one its close must end')
            const before = yield* documentWidths(page)

            yield* openPanel(page, viewport, threadId)
            const shown = yield* frameOf(page)
            assert.strictEqual(shown.thread, title, 'the panel is headed with the thread whose browser it shows')
            assert.isTrue(shown.url.startsWith(fixture), `the panel names the page the browser is on: ${shown.url}`)
            assert.isTrue(shown.src.startsWith(pngDataUrlPrefix), `the frame is a PNG the sidecar captured: ${shown.src.slice(0, 48)}`)
            assert.isAbove(shown.natural.width, 0, 'the browser decoded the frame to an image with a positive natural width')
            assert.isAbove(shown.natural.height, 0)
            const widths = yield* documentWidths(page)
            // A phone shows the panel inside its own width: the frame does not scroll the page sideways at 390 px. (A desk's
            // own shell is wider than its window before this panel opens, which `before` records and this does not claim.)
            if (viewport.width < 768) assert.isAtMost(widths.scroll, widths.client, `${viewport.name} does not scroll sideways with the frame drawn`)
            cells.push({
              cell: viewport.name,
              url: shown.url,
              natural: shown.natural,
              boxWidth: shown.boxWidth,
              color: shown.measured.color,
              before,
              after: widths,
            })

            const named = captureOf(viewport.name)
            if (named !== undefined) yield* paths.shoot(page, named)

            // Closing is the panel's own two presses, and the confirmation is its own state, never a timer.
            yield* Effect.promise(() => page.locator('[data-browser-action="close"]').first().click())
            yield* Effect.promise(() => page.locator('[data-browser-action="confirm-close"]').first().click())
            yield* seeVisible(page, `${panel}[data-browser-state="closed"]`, 60_000)
            assert.strictEqual(yield* text(page, threadHeading), title, 'the closed panel still names its thread')
            assert.strictEqual(yield* Effect.promise(() => page.locator(frameImage).count()), 0, 'a closed browser has no frame to show')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-browser-action="refresh"]').count()),
              0,
              'the closed panel draws nothing that would capture again',
            )

            // Nothing outlives the panel: the process this session started is gone and its profile directory removed.
            const after = yield* sidecarsOf(home)
            assert.deepStrictEqual(
              after.map(remaining => remaining.pid),
              [],
              'the closed browser left no sidecar process of this session',
            )
            if (sidecar !== undefined)
              assert.isFalse(yield* fs.exists(sidecar.profileDir), `the profile directory ${sidecar.profileDir} is removed with the browser`)

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')

          // Every cell asked for its own theme: a light cell and its dark sibling never render the same panel text.
          const light = new Map(cells.filter(cell => cell.cell.endsWith('light')).map(cell => [cell.cell.replace('-light', ''), cell]))
          for (const dark of cells.filter(cell => cell.cell.endsWith('dark'))) {
            const sibling = light.get(dark.cell.replace('-dark', ''))
            assert.isDefined(sibling, `a light cell was measured for ${dark.cell}`)
            assert.notStrictEqual(dark.color, sibling?.color, `${dark.cell} renders the panel in the dark theme`)
          }
          // A phone draws the frame at its own width, a desk at its panel's: the two viewports are two layouts, not one
          // picture scaled.
          const desk = cells.find(cell => cell.cell === 'desktop-light')
          const phone = cells.find(cell => cell.cell === 'phone-light')
          assert.isDefined(desk, 'the desktop cell was measured')
          assert.isDefined(phone, 'the phone cell was measured')
          assert.isBelow(phone?.boxWidth ?? 0, desk?.boxWidth ?? 0, 'the phone draws the frame narrower than the desk does')
          for (const cell of cells) yield* Effect.logInfo(`thread-browser cell ${JSON.stringify(cell)}`)
        }).pipe(Effect.scoped)
      },
      // Boots Vite and the kernel, then four cells of a real sidecar Chromium, a panel open, a capture and a close each:
      // the first cell waits for Vite to transform the plugin island.
      300_000,
    )
  })
})
