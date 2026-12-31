import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { builtCli, fill, platform, pressKey, seeAttached, type Viewport, waitStep } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A plugin enabled while a page is open registers its UI without a server restart (daily-driver report 2026-12-08, H2:
 * "enabling it in a running web app doesn't register its panel"): the enablement is written by another process, as
 * `notre plugins enable` in a shell does, the running server applies it as a new kernel generation, and the page draws the
 * new panel kind in its palette and opens it. Nothing is reloaded — a marker on `globalThis` would be gone — and the
 * dev process keeps serving.
 *
 * `policies` is the subject because it ships off by default on every installation, so the absence before the write is
 * the state a fresh person sees, and its panel kind is a plain one (no thread, no params): whatever makes its row and
 * its body appear is the generic path every plugin's UI takes.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** One CLI call on this session's home, its stdout; a nonzero exit fails the test with what it printed. */
const notre = (options: { readonly home: string; readonly project?: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const project = options.project ?? options.home
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const cli = yield* builtCli
    const [code, stdout, stderr] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cli, ...options.args], {
            cwd: project,
            env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: project, NOTRECODE_OPEN: '0' },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        return yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 'unbounded' },
        )
      }),
    )
    if (Number(code) !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${Number(code)}: ${stderr}`))

    return stdout
  })

const paletteRow = (page: Page, kind: string) => page.locator(`#palette-list [role="option"][data-value="action:panel.open:${kind}"]`)

/** The palette, searched: the list is attached once the page answered the query. */
const search = (page: Page, query: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', query)
    yield* waitStep({ page, step: 'the palette answered', locator: page.locator('#palette-list') })
  })

const closePalette = (page: Page) => pressKey(page, 'Escape')

/**
 * Marks this document as the one the test has been driving: a reload builds a new document from the server's HTML, so
 * the attribute the page itself writes is gone, and the panel's URL state writes (`?panel=…`) do not touch it.
 */
const markPage = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      document.documentElement.dataset.stayedPut = 'true'
    }),
  )

const stayedPut = (page: Page) => Effect.promise(() => page.evaluate(() => document.documentElement.dataset.stayedPut === 'true'))

describe('web: a plugin enabled while the page is open', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'plugins enable from the project reaches the dev server started with --project',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-enable-project-' })
          const { home, invoke } = yield* openLiveSession('[]', { devArgs: ['--project', project] })
          const listed = Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String }))
          const status = Effect.gen(function* () {
            const plugins = yield* Schema.decodeUnknownEffect(listed)(yield* invoke('plugins.list', { query: 'policies', onboarding: false }))

            return plugins.find(plugin => plugin.id === 'policies')?.status
          })
          assert.strictEqual(yield* status, 'disabled')
          // No explicit remote address. A second CLI read could see a local config write even if the server missed it.
          yield* notre({ home, project, args: ['plugins', 'enable', 'policies'] })
          assert.strictEqual(yield* status, 'enabled')
          const policies = Schema.Struct({ rules: Schema.Array(Schema.Unknown) })
          yield* Schema.decodeUnknownEffect(policies)(yield* invoke('policies.list', {}))
        }),
      liveTimeout,
    )

    it.effect(
      'registers its panel kind and opens it, on the desktop and a phone, with no reload',
      () =>
        Effect.gen(function* () {
          // Nothing has to be watched for one dev process and one browser.
          const { open, pageErrors, home } = yield* openLiveSession('[]')
          // The page's plugins answered before the absence below means anything.
          const ready = (page: Page) => Effect.promise(() => page.locator('[data-plugins="loaded"]').waitFor({ timeout: 60_000 }))
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* ready(page)
            yield* markPage(page)
            // The default installation: `policies` ships off, so its panel is not offered.
            yield* search(page, 'Open Policies')
            assert.strictEqual(yield* Effect.promise(() => paletteRow(page, 'policies').count()), 0, 'no Policies row while the plugin is off')
            yield* closePalette(page)
            // Enabled from another process, exactly as `notre plugins enable policies` in a shell does.
            yield* notre({ home, args: ['plugins', 'enable', 'policies'] })
            // The page follows the new generation: the row arrives without a reload, and its panel opens.
            yield* search(page, 'Open Policies')
            const row = paletteRow(page, 'policies')
            yield* waitStep({ page, step: 'the Policies row after the live enable', locator: row, timeout: 60_000 })
            yield* Effect.promise(() => row.click())
            yield* seeAttached(page, '#policies-panel')
            assert.strictEqual(yield* stayedPut(page), true, 'the page was never reloaded')
            yield* Effect.promise(() => page.close())
            // Disabled again, so the next viewport starts from the default installation too.
            yield* notre({ home, args: ['plugins', 'disable', 'policies'] })
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      liveTimeout,
    )
  })
})
