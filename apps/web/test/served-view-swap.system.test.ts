import { assert, describe, it } from '@effect/vitest'
import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { ViewManifests } from '../src/view-manifest.ts'
import { buildWeb, platform, runNotre, setupLeft, startOwnedServe } from '@notrecode/web-testing'

/**
 * A page open on `notre serve` when a new web build is served (`notre-update` then `notre serve --restart`): a build whose shell
 * is the page's own swaps the views that changed in place — no reload, the address, the window's state and the draft
 * kept. A build whose shell changed reloads the page once on reconnect onto the new build (default `web.reloadOnUpdate`,
 * owner 2026-12-20); with that setting off, or a changed chunk views share, or a view that cannot load, it swaps nothing
 * and offers the reload ("Reload to continue": the build came from a restarted server).
 *
 * The page's build is a real `vite build` of this tree (`src/build.ts --out-dir`), served from source with
 * `NOTRECODE_WEB_DIST`. The next build is that one with only the thread list's chunk changed — new content under a new
 * content-hashed name, its table entry and the manifest rewritten — which is what a build of a tree whose only edit is the
 * thread list looks like to a page (`src/view-manifest.ts`), without a second five-minute build.
 */

const cliEntry = `${import.meta.dirname}/../../cli/src/main.ts`
const threadList = '@notrecode/threads/ui/thread-list'

const Manifest = Schema.fromJsonString(
  Schema.Struct({ build: Schema.String, shell: Schema.String, stylesheet: Schema.NullOr(Schema.String), views: Schema.Record(Schema.String, Schema.String) }),
)
const CreatedThread = Schema.Struct({ id: Schema.String })

const seen = (locator: Locator, what: string) =>
  Effect.tryPromise(() => locator.waitFor({ state: 'visible', timeout: 90_000 })).pipe(
    Effect.catch(() =>
      Effect.flatMap(
        Effect.promise(() => locator.page().locator('body').innerText()),
        text => Effect.die(new Error(`the page never showed ${what}; it showed:\n${text.slice(0, 1_500)}`)),
      ),
    ),
  )

const composer = (page: Page) => page.getByRole('combobox', { name: 'Message' })

/**
 * The next build: `from` with the thread list's chunk replaced by `edit` of it under a new name (or by a name nothing
 * serves, `broken`), its table entry pointed there, and the manifest saying so; `shell` moves the shell's hash too.
 */
const nextBuild = (options: { readonly from: string; readonly to: string; readonly id: string; readonly shell?: boolean; readonly broken?: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.copy(options.from, options.to)
    const tableFile = path.join(options.to, 'views', 'plugin-islands.js')
    const table = yield* fs.readFileString(tableFile)
    const view = ViewManifests.tableViewsOf({ code: table, fileName: 'views/plugin-islands.js' }).find(entry => entry.key === threadList)
    if (view === undefined) return yield* Effect.die(new Error(`the plugin table names no ${threadList}`))
    const renamed = view.fileName.replace(/-[\w-]{8}\.js$/u, `-${options.id.padEnd(8, '0').slice(0, 8)}.js`)
    const code = yield* fs.readFileString(path.join(options.to, view.fileName))
    if (!code.includes('All threads')) return yield* Effect.die(new Error(`${view.fileName} has no "All threads" to change`))
    if (options.broken !== true) yield* fs.writeFileString(path.join(options.to, renamed), code.replaceAll('All threads', 'Every thread'))
    yield* fs.remove(path.join(options.to, view.fileName))
    yield* fs.writeFileString(tableFile, table.replaceAll(path.basename(view.fileName), path.basename(renamed)))
    const manifest = Schema.decodeUnknownSync(Manifest)(yield* fs.readFileString(path.join(options.to, ViewManifests.path)))
    const next = {
      ...manifest,
      build: options.id,
      shell: options.shell === true ? `${manifest.shell}-changed` : manifest.shell,
      views: { ...manifest.views, [`plugin:${threadList}`]: options.id },
    }
    yield* fs.writeFileString(path.join(options.to, ViewManifests.path), JSON.stringify(next))
    const index = path.join(options.to, 'index.html')
    yield* fs.writeFileString(index, (yield* fs.readFileString(index)).replace(`content="${manifest.build}"`, `content="${options.id}"`))
  })

/**
 * The manifest a build writes, worked out again from its files with the build's own function: every chunk under
 * `assets/` and `views/`, the entry and the stylesheet `index.html` names, and the two tables' entries.
 */
const manifestOf = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const html = yield* fs.readFileString(path.join(directory, 'index.html'))
    const entry = /<script\b[^>]*type="module"[^>]*src="\/([^"]+)"/u.exec(html)?.[1]
    const stylesheet = /<link\b[^>]*rel="stylesheet"[^>]*href="\/([^"]+\.css)"/u.exec(html)?.[1] ?? null
    const files = [
      ...(yield* fs.readDirectory(path.join(directory, 'assets'))).map(name => `assets/${name}`),
      ...(yield* fs.readDirectory(path.join(directory, 'views'))).map(name => `views/${name}`),
    ].filter(fileName => fileName.endsWith('.js'))
    const tables = yield* Effect.forEach([{ kind: 'plugin' as const, fileName: 'views/plugin-islands.js' }], table =>
      Effect.map(fs.readFileString(path.join(directory, table.fileName)), code => ({
        ...table,
        views: ViewManifests.tableViewsOf({ code, fileName: table.fileName }),
      })),
    )
    return yield* Effect.promise(() =>
      ViewManifests.of({ chunks: files.map(fileName => ({ fileName, isEntry: fileName === entry })), tables, stylesheet, hash: ViewManifests.contentHash }),
    )
  })

/** The chunks whose code imports `fileName` (`from"./x.js"`, `import("./x.js")`), by file name. */
const importersOf = (options: { readonly directory: string; readonly fileName: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const name = path.basename(options.fileName)
    const files = (yield* fs.readDirectory(path.join(options.directory, 'assets'))).filter(file => file.endsWith('.js')).map(file => `assets/${file}`)
    const importing = yield* Effect.forEach(files, file =>
      Effect.map(fs.readFileString(path.join(options.directory, file)), code =>
        new RegExp(`(?:from|import\\()\\s*["']\\./${name.replaceAll('.', '\\.')}["']`, 'u').test(code) ? [file] : [],
      ),
    )

    return importing.flat()
  })

/**
 * The next build where only a chunk that the thread list and another view both import changed (a contracts or client
 * module views share, not one the entry imports): new content under a new name, every importer pointed there, and the
 * manifest worked out again from the files. Swapping the thread list alone would run two copies of that module.
 */
const sharedBuild = (options: { readonly from: string; readonly to: string; readonly id: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.copy(options.from, options.to)
    const own = yield* manifestOf(options.to)
    const emitted = Schema.decodeUnknownSync(Manifest)(yield* fs.readFileString(path.join(options.to, ViewManifests.path)))
    assert.deepStrictEqual(own, emitted, 'the files say what the build wrote: the manifest is worked out the same way here')
    const table = yield* fs.readFileString(path.join(options.to, 'views', 'plugin-islands.js'))
    const views = ViewManifests.tableViewsOf({ code: table, fileName: 'views/plugin-islands.js' })
    const threadListFile = views.find(view => view.key === threadList)?.fileName
    const viewFiles = new Set(views.map(view => view.fileName))
    const html = yield* fs.readFileString(path.join(options.to, 'index.html'))
    const entry = /<script\b[^>]*type="module"[^>]*src="\/([^"]+)"/u.exec(html)?.[1] ?? ''
    const threadListCode = yield* fs.readFileString(path.join(options.to, threadListFile ?? ''))
    const imported = [...threadListCode.matchAll(/from\s*["']\.\/([^"']+\.js)["']/gu)].map(match => `assets/${match[1] ?? ''}`)
    const candidates = yield* Effect.forEach(imported, fileName =>
      Effect.map(importersOf({ directory: options.to, fileName }), importers => ({
        fileName,
        importers,
        shared: importers.some(importer => importer !== threadListFile && viewFiles.has(importer)) && !importers.includes(entry),
      })),
    )
    const shared = candidates.find(candidate => candidate.shared)
    if (shared === undefined) return yield* Effect.die(new Error(`no chunk the thread list shares with another view only: ${JSON.stringify(candidates)}`))
    const renamed = shared.fileName.replace(/-[\w-]{8}\.js$/u, `-${options.id.padEnd(8, '0').slice(0, 8)}.js`)
    yield* fs.writeFileString(path.join(options.to, renamed), `${yield* fs.readFileString(path.join(options.to, shared.fileName))}\n// changed\n`)
    yield* fs.remove(path.join(options.to, shared.fileName))
    for (const importer of shared.importers) {
      const file = path.join(options.to, importer)
      yield* fs.writeFileString(file, (yield* fs.readFileString(file)).replaceAll(path.basename(shared.fileName), path.basename(renamed)))
    }
    const next = yield* manifestOf(options.to)
    assert.notStrictEqual(next.shell, own.shell, 'a chunk only views share is shell code')
    yield* fs.writeFileString(path.join(options.to, ViewManifests.path), JSON.stringify(next))
    yield* fs.writeFileString(path.join(options.to, 'index.html'), html.replace(`content="${own.build}"`, `content="${next.build}"`))
  })

interface Opened {
  readonly page: Page
  readonly loads: () => number
  readonly url: string
}

/** Serves `own` from a scratch home: a page opened on it and `swapTo` serve the next build. */
const startOn = (options: {
  readonly root: string
  readonly own: string
  /** Default on: a build the page cannot swap reloads it on reconnect; off leaves the Reload to continue bar. */
  readonly reloadOnUpdate?: boolean
  /** Threads created in the scratch project before the page opens, so the thread list scrolls. */
  readonly seedThreads?: number
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = path.join(options.root, 'home')
    const project = path.join(options.root, 'project')
    const served = path.join(options.root, 'served')
    for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.copy(options.own, served)
    const config =
      options.reloadOnUpdate === false ? { plugins: { builtin: { web: { config: { setupOpens: 'never', reloadOnUpdate: false } } } } } : setupLeft({})
    yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`)
    const env = { NOTRECODE_SHARED_SERVER: 'off', NOTRECODE_SERVE_PROBATION_MS: '2000', NOTRECODE_WEB_DIST: served }
    const serve = yield* startOwnedServe({ bundle: cliEntry, home, cwd: project, env, args: ['--no-hot'] })
    yield* Effect.addFinalizer(() => serve.closeOwnerPipe)
    if (options.seedThreads !== undefined) {
      const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
      yield* Effect.promise(async () => {
        for (let index = 1; index <= (options.seedThreads ?? 0); index += 1) {
          const response = await fetch(`${serve.url}/invoke/threads.create`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ title: `Thread ${index} for scroll`, project }),
          })
          if (!response.ok) throw new Error(`threads.create answered ${response.status}: ${await response.text()}`)
          const created = Schema.decodeUnknownSync(CreatedThread)(await response.json())
          const message = await fetch(`${serve.url}/invoke/messages.send`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ thread: created.id, parts: [{ _tag: 'Text', text: 'scroll seed' }] }),
          })
          if (!message.ok) throw new Error(`messages.send answered ${message.status}: ${await message.text()}`)
        }
      })
    }

    return { home, project, served, serve, env }
  })

/** Opens the page on the served build, with a draft in the composer and a marker on its window. */
const openPage = (options: { readonly browser: Browser; readonly url: string }) =>
  Effect.gen(function* () {
    const page = yield* Effect.promise(() => options.browser.newPage({ viewport: { width: 1280, height: 800 } }))
    yield* Effect.promise(() => page.goto(options.url))
    yield* seen(composer(page), 'the composer')
    yield* seen(page.getByText('All threads').first(), 'the thread list')
    yield* Effect.promise(() => composer(page).fill('a draft typed before the update'))
    yield* Effect.promise(() => page.evaluate(() => void (globalThis.window.__swapMarker = 1)))
    let loads = 0
    page.on('load', () => (loads += 1))

    return { page, loads: () => loads, url: page.url() } satisfies Opened
  })

/** Serves `next` through `notre serve --restart`: what the page does next is the test's. */
const swapTo = (options: Effect.Success<ReturnType<typeof startOn>> & { readonly next: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    // The old server read its build into memory at boot; the new one reads what the directory holds now.
    yield* fs.remove(options.served, { recursive: true })
    yield* fs.copy(options.next, options.served)
    // The successor runs with this command's environment: the same web directory, which now holds the next build.
    const restarted = yield* runNotre({
      bundle: cliEntry,
      home: options.home,
      cwd: options.project,
      args: ['serve', '--restart', '--no-hot', '--json'],
      env: options.env,
    })

    assert.strictEqual(restarted.code, 0, `notre serve --restart: ${restarted.stderr}${restarted.stdout}`)
  })

/** What every outcome keeps: the same document, its window, its address and its draft. */
const keptThePage = (opened: Opened) =>
  Effect.gen(function* () {
    assert.strictEqual(opened.loads(), 0, 'the page did not reload')
    assert.strictEqual(yield* Effect.promise(() => opened.page.evaluate(() => globalThis.window.__swapMarker)), 1, 'the window kept its state')
    assert.strictEqual(opened.page.url(), opened.url, 'the address is unchanged')
    assert.include(yield* Effect.promise(() => composer(opened.page).innerText()), 'a draft typed before the update', 'the draft is kept')
  })

/** Dismisses the update card so the next restart has to show its own. */
const dismissUpdate = (opened: Opened) =>
  Effect.promise(async () => {
    await opened.page.locator('#connection-notice [data-connection-later]').click()
    await opened.page.locator('#connection-notice[data-status="update"]').waitFor({ state: 'detached', timeout: 30_000 })
  })

declare global {
  interface Window {
    __swapMarker?: number
  }
}

describe('web: a new build swaps the views it can, in place', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a changed view swaps without a reload; a changed shell reloads once onto the new build; with reload-on-update off, a changed shared chunk or an unloadable view offers Reload to continue',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-view-swap-' })
          const own = path.join(scratch, 'build-a')
          yield* buildWeb(own)
          yield* nextBuild({ from: own, to: path.join(scratch, 'build-view'), id: 'viewswap' })
          yield* nextBuild({ from: own, to: path.join(scratch, 'build-shell'), id: 'shellchg', shell: true })
          yield* nextBuild({ from: own, to: path.join(scratch, 'build-broken'), id: 'brokenvw', broken: true })
          yield* sharedBuild({ from: own, to: path.join(scratch, 'build-shared'), id: 'sharedch' })
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )

          // The view swap and the shell reload share one server, page and browser: the shell case comes after the
          // view swap, whose page is already on a shell the new one replaces.
          const main = yield* startOn({ root: path.join(scratch, 'main'), own, seedThreads: 40 })
          const swapped = yield* openPage({ browser, url: main.serve.url })
          yield* seen(swapped.page.locator('#thread-list [data-thread]').first(), 'the thread list rows')
          const list = swapped.page.locator('#thread-list')
          yield* Effect.promise(() => list.evaluate(element => (element.scrollTop = 120)))
          const scrolled = yield* Effect.promise(() => list.evaluate(element => element.scrollTop))
          assert.isAbove(scrolled, 0, 'the thread list scrolls before the swap')
          // Only the thread list changed: it draws from the new build, keeps its own scroll, and nothing else moved.
          yield* swapTo({ ...main, next: path.join(scratch, 'build-view') })
          yield* seen(swapped.page.getByText('Every thread').first(), 'the thread list from the new build')
          yield* keptThePage(swapped)
          assert.strictEqual(
            yield* Effect.promise(() => swapped.page.locator('#connection-notice[data-status="update"]').count()),
            0,
            'no prompt for a view swap',
          )
          yield* Effect.promise(() =>
            swapped.page.waitForFunction(expected => document.querySelector<HTMLElement>('#thread-list')?.scrollTop === expected, scrolled, {
              timeout: 30_000,
            }),
          )
          assert.closeTo(
            yield* Effect.promise(() => list.evaluate(element => element.scrollTop)),
            scrolled,
            1,
            'the swapped view keeps the scroll of its own container',
          )

          // The shell changed: under the default setting the reconnect reloads once onto the new build, keeping the draft.
          const reloaded = swapped.page.waitForEvent('load', { timeout: 180_000 })
          yield* swapTo({ ...main, next: path.join(scratch, 'build-shell') })
          yield* Effect.promise(() => reloaded)
          yield* seen(swapped.page.getByText('Every thread').first(), 'the thread list from the reloaded build')
          assert.strictEqual(swapped.loads(), 1, 'the page reloaded once onto the new shell')
          assert.strictEqual(swapped.page.url(), swapped.url, 'the address is unchanged')
          assert.include(yield* Effect.promise(() => composer(swapped.page).innerText()), 'a draft typed before the update', 'the draft is kept')

          // The two outcomes that keep the page's own build share one server and one page: with reload-on-update off
          // each next build restarts the server, and the page stays on the build it booted with.
          const prompt = yield* startOn({ root: path.join(scratch, 'prompt'), own, reloadOnUpdate: false })
          const sharedPage = yield* openPage({ browser, url: prompt.serve.url })

          // The changed view cannot load from the new build: the drawn one stays, and the bar offers the reload.
          yield* swapTo({ ...prompt, next: path.join(scratch, 'build-broken') })
          yield* seen(sharedPage.page.locator('#connection-notice[data-status="update"]', { hasText: 'Reload to continue' }), 'the Reload to update bar')
          yield* keptThePage(sharedPage)
          assert.isAbove(yield* Effect.promise(() => sharedPage.page.getByText('All threads').count()), 0, 'the old thread list stays, never a blank panel')
          yield* dismissUpdate(sharedPage)

          // A chunk the drawn thread list and another, undrawn view share changed: no swap, so no view ever holds a second
          // copy of it; the bar offers the reload, the drawn view stays old, and no table of the new build was even read.
          yield* Effect.promise(() => sharedPage.page.evaluate(() => performance.clearResourceTimings()))
          yield* swapTo({ ...prompt, next: path.join(scratch, 'build-shared') })
          yield* seen(sharedPage.page.locator('#connection-notice[data-status="update"]', { hasText: 'Reload to continue' }), 'the Reload to update bar')
          yield* keptThePage(sharedPage)
          assert.isAbove(yield* Effect.promise(() => sharedPage.page.getByText('All threads').count()), 0, 'the drawn view keeps the page’s own build')
          const adopted = yield* Effect.promise(() =>
            sharedPage.page.evaluate(() =>
              performance
                .getEntriesByType('resource')
                .filter(entry => entry.name.includes('?build='))
                .map(entry => entry.name),
            ),
          )
          assert.deepStrictEqual(adopted, [], 'neither view table of the new build was loaded, so no view moved to it')
        }).pipe(Effect.scoped),
      // One `vite build` of the web app, two starts from source, four restarts and one browser.
      780_000,
    )
  })
})
