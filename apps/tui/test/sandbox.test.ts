import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Path, Queue, Schema, Stream } from 'effect'
import { build, type RolldownOutput } from 'rolldown'
import healthScreen from '@notrecode/health/tui/health'
import pluginsScreen from '@notrecode/plugin-manager/tui/plugins'
import healthScenes from '../../../plugins/health/ui/scenes.ts'
import { bundleExternals } from '../../../tooling/build-externals.ts'
import { SceneIndex } from '@notrecode/cli-plugin/testing/scenes/discovery'
import { bundleTui } from '../bench/bundle.ts'
import { Sandbox } from '../sandbox/model.ts'
import { runSandbox } from '../sandbox/viewer.ts'
import { makeFrames, makeTestTerminal } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The terminal scene browser (`plans/sandbox.md` §4.6, §5C): the picker lists every registered screen with its plugin's
 * scenes, the arrows move the selection, and `enter` opens the real screen on the scene's fixtures through the fake kernel
 * — the same scene the `/health` snapshots and the web showcase use. The last block proves the viewer is a repository
 * script and nothing more: neither the TUI bundle `notre` ships, nor `@notrecode/tui` (the CLI's only door into the TUI), nor
 * the CLI bundle itself reaches a sandbox module.
 */

const root = new URL('../../../', import.meta.url).pathname

/** The repository index as the viewer discovers it: one entry, the Health declaration, with its scenes. */
const index = [{ file: SceneIndex.fileOf('health'), scenes: healthScenes }]

/** What the viewer lists: the screen a scene names, and one no scene covers. */
const listed = Sandbox.screens({ screens: [healthScreen, pluginsScreen], index })

/** Everything the terminal was asked to draw, joined: the picker writes its own text and the TUI writes frames. */
const drawnText = (terminal: { readonly output: ReadonlyArray<string> }): string => terminal.output.join('')

const picker = (change: { readonly selected?: number; readonly columns?: number; readonly rows?: number } = {}) =>
  Sandbox.draw({ screens: listed, selected: change.selected ?? 0, columns: change.columns ?? 100, rows: change.rows ?? 40 })

const lines = (text: string) => text.split('\n')

describe('the TUI scene picker', () => {
  it('lists every registered screen, with the scenes its plugin declares and nothing else', () => {
    assert.deepStrictEqual(
      listed.map(group => group.screen.id),
      ['health', 'plugins'],
      'every screen it is given, in order',
    )
    const health = listed.find(group => group.screen.id === 'health')
    assert.deepStrictEqual(
      health?.scenes.map(entry => entry.scene.id),
      [
        'health-empty',
        'health-loading',
        'health-error',
        'health-populated',
        'health-populated-doctor',
        'health-many',
        'health-phone',
        'health-cache-alert',
        'health-cache-alert-phone',
      ],
      'the Health scenes open the Health screen, in declaration order',
    )
    assert.deepStrictEqual(
      listed.filter(group => group.screen.id !== 'health').map(group => group.scenes.length),
      [0],
      'a screen no plugin declared scenes for stays listed and uncovered',
    )
  })

  it('leaves out a screen this connection refuses to open, so no row opens nothing', () => {
    // A scene opens its screen by that screen's slash command; a screen whose `when` refuses this connection (here: no
    // thread open) must not offer its rows.
    const gated = { ...pluginsScreen, id: 'gated', when: (model: { readonly selected: string | null }) => model.selected !== null }
    const noThread = { channel: 'local', selected: null, tools: null } as const
    assert.deepStrictEqual(
      Sandbox.openable([pluginsScreen, gated], noThread).map(screen => screen.id),
      ['plugins'],
    )
    assert.include(
      Sandbox.openable([pluginsScreen, gated], { ...noThread, selected: 't1' }).map(screen => screen.id),
      'gated',
      'with a thread open the screen can open, so it is offered',
    )
  })

  it('moves through scene rows only, wrapping at both ends, and names the screen a scene opens', () => {
    const rows = Sandbox.rows(listed)
    assert.deepStrictEqual(
      rows.map(entry => `${entry.screen.id} ${entry.scene.id}`),
      [
        'health health-empty',
        'health health-loading',
        'health health-error',
        'health health-populated',
        'health health-populated-doctor',
        'health health-many',
        'health health-phone',
        'health health-cache-alert',
        'health health-cache-alert-phone',
      ],
    )
    assert.strictEqual(Sandbox.move(rows, 0, -1), 8, 'up from the first row wraps to the last')
    assert.strictEqual(Sandbox.move(rows, 8, 1), 0, 'down from the last row wraps to the first')
    assert.strictEqual(Sandbox.selectedScene(listed, 3)?.scene.id, 'health-populated')
    assert.strictEqual(Sandbox.selectedScene(listed, 99), undefined, 'no row is selected on an index nobody drew')
  })

  it('draws one header per screen, the selected scene marked, and the keys', () => {
    const frame = picker({ selected: 3 })
    const drawn = lines(frame)
    assert.strictEqual(drawn[0], 'notrecode TUI scenes · 2 screens · 9 scenes')
    assert.include(frame, '  Health  /health')
    assert.match(frame, /^ {4}› health-populated +populated +Background failures, one of them recovered/mu)
    assert.include(frame, '    (no scenes declared)')
    assert.strictEqual(drawn.at(-1), '↑↓ move · enter open · q quit')
    assert.notInclude(frame, '› health-empty', 'only the selected scene carries the marker')
  })

  it('scrolls the window to keep the selected row visible', () => {
    const frame = picker({ selected: 6, rows: 9 })
    assert.include(frame, '› health-phone')
    assert.include(frame, 'health-error')
    assert.notInclude(frame, '  Health  /health', 'the window scrolled the screen header out to show the last row')
    assert.notInclude(frame, '  Checkpoints  /checkpoints', 'the window holds the rows around the selection, not the whole list')
  })

  it('says what to resize instead of drawing a frame nobody can read, and fits every line to the width', () => {
    assert.strictEqual(
      picker({ columns: 30, rows: 20 }),
      'the scene picker needs a 40x8 terminal; this one is 30x20. Resize the terminal, then run `node --run sandbox:tui` again.',
    )
    const narrow = picker({ columns: 40 })
    const widest = Math.max(...lines(narrow).map(line => Array.from(line).length))
    assert.isAtMost(widest, 40, 'every line is cut to the terminal width')
    assert.include(narrow, 'notrecode TUI scenes', 'the header survives the cut')
  })
})

/** The next picker frame, or a failure naming what never came: the picker reports every frame it drew. */
const nextPicker = (pickers: Queue.Queue<string>) =>
  Effect.gen(function* () {
    const next = yield* Queue.take(pickers).pipe(
      Effect.timeoutOption('10 seconds'),
      Effect.map(option => (option._tag === 'Some' ? option.value : undefined)),
    )
    if (next === undefined) return yield* Effect.die(new Error('the picker stopped drawing: no frame within 10 s, so the viewer hung'))

    return next
  })

describe('the terminal scene browser', () => {
  it.live(
    'arrows move, enter opens the real health screen on the populated scene, esc returns and q leaves',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const terminal = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const chunks = yield* Queue.unbounded<string>()
        const pickers = yield* Queue.unbounded<string>()
        const frames = yield* makeFrames
        const viewer = yield* runSandbox({
          root,
          terminal: terminal.terminal,
          input: Stream.fromQueue(chunks),
          color: '256',
          onPicker: text => Queue.offer(pickers, text),
          onFrame: frames.onFrame,
        }).pipe(Effect.orDie, Effect.forkScoped)

        // The first frame is the whole list: every plugin screen a scene names (Health among them) and the core ones.
        const first = yield* nextPicker(pickers)
        const counted = /notrecode TUI scenes · (\d+) screens · (\d+) scenes/u.exec(first)
        assert.isNotNull(counted, 'the header counts the screens and the scenes')
        const scenes = Number(counted?.[2] ?? 0)

        // Down until the Health populated scene is selected: the arrows move scene rows, one at a time, never screens.
        let picked = first
        for (let step = 0; step < scenes && !picked.includes('› health-populated'); step++) {
          yield* Queue.offer(chunks, '\u001b[B')
          const next = yield* nextPicker(pickers)
          assert.strictEqual(next.split('› ').length, 2, 'one scene is selected at a time')
          picked = next
        }
        assert.include(picked, '› health-populated')

        yield* Queue.offerAll(chunks, ['\r'])
        const opened = yield* frameMatching(
          frames,
          seen =>
            seen.model.overlay._tag === 'Screen' &&
            seen.model.overlay.id === 'health' &&
            seen.text.includes('✗ usage.record · 3×') &&
            // The lease the terminal opened on its own connection: the preview runs the real loop, so its status line is the
            // one the snapshot holds, not the frame drawn before the pairing answered.
            seen.text.includes('pair <lease>'),
          'the health screen from the populated scene, its lease in the status line',
        )
        // The viewer and the `/health` snapshot test draw the same frame from the same scene: one scene, one real screen.
        const snapshot = yield* fs.readFileString(path.join(root, 'apps/tui/test/__screens__/screen-health-80x24.txt'))
        assert.strictEqual(opened.text.trimEnd(), snapshot.trimEnd(), 'the viewer drew the frame the snapshot holds')

        // Esc closes the screen; the picker takes the terminal back and draws the same list, still on that scene.
        yield* Queue.offerAll(chunks, ['\u001b'])
        const back = yield* nextPicker(pickers)
        assert.include(back, counted?.[0] ?? '', 'the same list')
        assert.include(back, '› health-populated', 'the picker kept the selection across the preview')

        yield* Queue.offerAll(chunks, ['q'])
        yield* Fiber.join(viewer)
        assert.include(drawnText(terminal), '\u001b[?25h', 'the picker puts the cursor back when it leaves')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The real TUI loop draws its frame over the fake kernel, then the picker returns: about a second here, more when loaded.
    30_000,
  )
})

/** Every module a bundle rendered, by absolute path: what the bundler included, not a string search of minified bytes. */
const moduleIds = (output: RolldownOutput): ReadonlyArray<string> => output.output.flatMap(item => (item.type === 'chunk' ? item.moduleIds : []))

/** The scene tooling, a plugin's declaration, or the viewer. */
const sandboxModule = /\/apps\/tui\/sandbox\/|\/packages\/ui-scenes\/|\/plugins\/[^/]+\/ui\/scenes\.ts$/u

const PackageManifest = Schema.Struct({
  exports: Schema.Record(Schema.String, Schema.String),
  bin: Schema.Record(Schema.String, Schema.String),
})

describe('the scene viewer is a repository script, never a shipped one', () => {
  it.live(
    'no bundle reaches a sandbox module, and the package the CLI imports has no sandbox entry',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const project = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-sandbox-bundle-' })
        const bundled = (entry: string, name: string) =>
          Effect.promise(() => bundleTui({ entry: path.join(project, entry), outDir: path.join(work, name), write: false }))

        const tui = yield* bundled('apps/tui/src/main.ts', 'tui')
        const packageEntry = yield* bundled('apps/tui/src/index.ts', 'package')
        const firstPaint = yield* bundled('apps/tui/src/first-paint.ts', 'first-paint')
        const viewer = yield* bundled('apps/tui/sandbox/main.ts', 'viewer')
        const cli = yield* Effect.promise(() =>
          build({
            input: path.join(project, 'apps/cli/src/main.ts'),
            platform: 'node',
            external: [...bundleExternals],
            logLevel: 'silent',
            write: false,
            output: { dir: path.join(work, 'cli'), entryFileNames: 'notre.mjs', format: 'esm', minify: true, codeSplitting: true },
          }),
        )

        // The scan can fail: the viewer's own bundle holds the tooling and its kernel, which is what a leaked import looks like.
        assert.isAbove(
          moduleIds(viewer).filter(id => sandboxModule.test(id)).length,
          0,
          'the viewer bundle was built without the scene tooling, so the scan would prove nothing',
        )
        const shipped: ReadonlyArray<readonly [string, RolldownOutput]> = [
          ['the TUI bundle notre ships', tui],
          ['the @notrecode/tui package entry the CLI imports', packageEntry],
          ['the @notrecode/tui/first-paint subpath the CLI imports', firstPaint],
          ['the CLI bundle', cli],
        ]
        for (const [name, output] of shipped)
          assert.deepStrictEqual(
            moduleIds(output).filter(id => sandboxModule.test(id)),
            [],
            `${name} reached a sandbox module`,
          )

        // The exports map is the CLI's whole door into the package, and every module it opens is one a bundle above rendered
        // (`notre tui` is the package's own command, so the CLI bundle carries it): never a subpath that could name the viewer.
        const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest))(yield* fs.readFileString(path.join(project, 'apps/tui/package.json')))
        assert.deepStrictEqual(Object.keys(manifest.exports), ['.', './cli/thin-tui', './cli/tui', './first-paint', './raw-terminal', './setting'])
        const rendered = new Set(shipped.flatMap(([, output]) => moduleIds(output)))
        assert.deepStrictEqual(
          Object.values(manifest.exports).filter(file => !rendered.has(path.join(project, 'apps/tui', file))),
          [],
          'every exported module was scanned above',
        )
        assert.deepStrictEqual(manifest.bin, { 'notrecode-tui': './src/main.ts' })

        // And the script that runs it is a repository script, not a `notre` command.
        const scripts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) })))(
          yield* fs.readFileString(path.join(project, 'package.json')),
        )
        assert.strictEqual(scripts.scripts['sandbox:tui'], 'node apps/tui/sandbox/main.ts')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Four in-memory rolldown bundles, the CLI's included: measured at about 6 s on this machine, more when loaded.
    120_000,
  )
})
