import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Scratch } from '../src/scratch/instance.ts'

/**
 * `shot --select`/`--role` on a real scratch instance: Settings is reached on both viewports through the ordered steps
 * (a phone opens its More drawer first, a selector opens Settings, a role+name clicks the tab inside the open dialog),
 * an ambiguous selector is refused naming itself, and `down` proves nothing is left running. The text-only path this
 * replaces could not reach it: "Usage" also names a rail tab, and a phone has no "Settings" text to click.
 *
 * A `--expect` string the page never shows is named as such: viewport, route, the quoted text, and the page kept as
 * `-failed.png`. A phone draws Settings › Usage as the section alone (its island does not swap in at 390 px), so the
 * island's own words are awaited on desktop only.
 *
 * Settings opens as a tab by default since fa6801be4; with no dialog open, `--role` searches the whole page, where a
 * phone's tab switcher also names a Usage panel. The instance is set to open Settings over the page
 * (`web.settingsOpensIn overlay`, through the scratch's own `notre`), so the role step is the dialog-scoped one this
 * test is about.
 */

const repoRoot = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '..', '..'))

const runScratch = (options: { readonly args: ReadonlyArray<string>; readonly env?: Record<string, string> }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const host = yield* Host
    const root = yield* repoRoot
    const handle = yield* spawner.spawn(
      ChildProcess.make(host.execPath, [path.join(root, 'verification', 'src', 'scratch', 'main.ts'), ...options.args], {
        cwd: root,
        env: options.env ?? {},
        extendEnv: true,
        stdin: 'ignore',
      }),
    )
    const [code, stdout, stderr] = yield* Effect.all(
      [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
      { concurrency: 'unbounded' },
    )

    return { code: Number(code), stdout, stderr }
  })

/** The one JSON line `up --json` prints: where the instance and its evidence are. */
const Started = Schema.fromJsonString(Schema.Struct({ dir: Schema.String, evidence: Schema.String }))

describe('shot by selector and role', () => {
  it.live(
    'captures Settings › Usage on desktop and phone, refuses an ambiguous selector, and tears the instance down',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const evidence = yield* fs.realPath(yield* fs.makeTempDirectory({ prefix: 'scratch-shot-select-' }))
        yield* Effect.addFinalizer(() => fs.remove(evidence, { recursive: true }).pipe(Effect.ignore))

        const started = yield* runScratch({ args: ['up', '--json', '--evidence', evidence] })
        expect(started.code, started.stderr).toBe(0)
        const line = started.stdout.trim().split('\n').at(-1) ?? ''
        const instance = yield* Schema.decodeUnknownEffect(Started)(line).pipe(
          Effect.mapError(() => new Error(`up --json printed no state line:\n${started.stdout}${started.stderr}`)),
        )
        // Whatever happens next, the instance is stopped: a stray Vite/Chromium is not a test failure to leave behind.
        // In-process, because a finalizer that spawns a new process cannot rely on the closing scope.
        yield* Effect.addFinalizer(() => Scratch.down({ dir: instance.dir, dryRun: false }).pipe(Effect.ignore))
        const overlay = yield* runScratch({ args: ['notre', '--dir', instance.dir, '--', 'config', 'set', 'web.settingsOpensIn', 'overlay'] })
        expect(overlay.code, overlay.stderr).toBe(0)

        // An ambiguous selector is refused, and the message names the selector and the number that matched.
        const ambiguous = yield* runScratch({
          args: ['shot', '--dir', instance.dir, '--name', 'ambiguous', '--viewport', 'desktop', '--select', 'button'],
        })
        expect(ambiguous.code).toBe(1)
        expect(ambiguous.stderr).toContain("--select 'button': matched")
        expect(ambiguous.stderr).toMatch(/--select 'button': matched \d+ visible element\(s\); expected exactly 1/u)

        // A selector that matches nothing is refused the same way, naming itself.
        const missing = yield* runScratch({
          args: ['shot', '--dir', instance.dir, '--name', 'missing', '--viewport', 'desktop', '--select', '#not-a-real-control'],
        })
        expect(missing.code).toBe(1)
        expect(missing.stderr).toContain("--select '#not-a-real-control': matched 0 visible element(s); expected exactly 1")

        // `--expect` text that never renders is its own diagnosis: the viewport, the route, the string it waited for, and
        // the page kept as `-failed.png`. It never blames the connection, and it never prints the full URL.
        const neverShown = yield* runScratch({
          args: ['shot', '--dir', instance.dir, '--name', 'expect-missing', '--viewport', 'desktop', '--at', '/', '--expect', 'never-visible-scratch-sentinel'],
        })
        expect(neverShown.code).toBe(1)
        expect(neverShown.stderr).toContain("desktop screenshot of / never showed 'never-visible-scratch-sentinel'")
        expect(neverShown.stderr).not.toContain('never showed the settled, connected app')
        expect(neverShown.stderr).not.toContain('http://')
        expect(yield* fs.exists(path.join(instance.evidence, 'expect-missing-desktop-failed.png'))).toBe(true)
        expect(yield* fs.exists(path.join(instance.evidence, 'expect-missing-desktop.webp'))).toBe(false)

        // The ordered steps reach Settings › Usage on both viewports. The desktop pair then waits for the Usage
        // island's own words: reaching the panel is one claim, drawing its report is another, and a phone draws the
        // section alone.
        const shot = yield* runScratch({
          args: [
            'shot',
            '--dir',
            instance.dir,
            '--name',
            'settings-usage',
            '--phone-tap',
            'More',
            '--select',
            '#open-settings',
            '--role',
            'tab:Usage',
            '--expect',
            'Usage',
          ],
        })
        expect(shot.code, shot.stderr).toBe(0)
        const desktop = path.join(instance.evidence, 'settings-usage-desktop.webp')
        const phone = path.join(instance.evidence, 'settings-usage-phone.webp')
        expect(shot.stdout).toContain(desktop)
        expect(shot.stdout).toContain(phone)
        for (const file of [desktop, phone]) expect((yield* fs.stat(file)).size).toBeGreaterThan(5_000)
        expect(yield* fs.exists(path.join(instance.evidence, 'settings-usage-desktop-failed.png'))).toBe(false)

        const content = yield* runScratch({
          args: [
            'shot',
            '--dir',
            instance.dir,
            '--name',
            'settings-usage-content',
            '--viewport',
            'desktop',
            '--select',
            '#open-settings',
            '--role',
            'tab:Usage',
            '--expect',
            'No model call in this window',
          ],
        })
        expect(content.code, content.stderr).toBe(0)
        expect((yield* fs.stat(path.join(instance.evidence, 'settings-usage-content-desktop.webp'))).size).toBeGreaterThan(5_000)

        // The teardown is the proof: the process group is stopped, the scratch dir is gone, and nothing names it.
        const down = yield* runScratch({ args: ['down', '--dir', instance.dir] })
        expect(down.code, down.stderr).toBe(0)
        expect(down.stdout).toContain('0 processes name it')
        expect(yield* fs.exists(instance.dir)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Justified: a real Vite cold start, five Chromium captures (two pairs, two refusals, one 30 s `--expect` wait)
    // and the teardown.
    360_000,
  )
})
