import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import {
  runTui,
  makeFrames,
  makeTestTerminal,
  scratchHome,
  type Seen,
  frameMatching,
  bootedConnection,
  loadedBuiltins,
  threadScreenBuiltins,
} from '@notrecode/cli-plugin/testing/tui'

/**
 * The Config screen (channel parity 5, the TUI half): what this installation changed away from the defaults, one row per
 * setting grouped by plugin, `/` narrowing the list through `config.search` and `u` — pressed twice — putting the
 * highlighted key back on its default. Nothing is mocked: `config.diff`, `config.search` and `config.unset` are the real
 * built-in config plugin's, over the scratch home's own `config.json`.
 */

/** The thread screen and the settings screen. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'config'])

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

/** No thread is open here, so the frame is settled once the runtime answered: nothing else fills the status line. */
const settled = (seen: Seen) => seen.model.connection === 'ready'
const screen = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay : undefined)
const inScreen = (seen: Seen) => screen(seen)?.id === 'config' && screen(seen)?.loading === false && settled(seen)
const shows = (seen: Seen) => inScreen(seen) && seen.text.includes('Config ·')

/** The rows as `key` values, the way the list shows them in order. */
const keys = (seen: Seen) => (screen(seen)?.rows ?? []).map(row => row.key)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Two settings this installation changed, in two plugins: neither is one a running runtime rebinds on. */
const changed = { tui: { mouse: false }, approvals: { mode: 'auto-edit' } }

const start = (config: typeof changed) =>
  Effect.gen(function* () {
    const home = yield* scratchHome(config)
    // `config: true` is what `notre tui` boots: the settings registry plugin, last, over every other built-in.
    const connection = yield* bootedConnection({
      home,
      project: null,
      capabilities: ['models', 'agent-loop'],
      scripted: [{ text: ['Ready.'] }],
      config: true,
      onlyBuiltins: builtins,
    })
    yield* Effect.addFinalizer(() => connection.close)
    const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
    const frames = yield* makeFrames
    const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
      Effect.provideService(Terminal.Terminal, term.terminal),
      Effect.forkScoped,
    )
    yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')
    // `/config` from the slash list, the way a person finds it: the row needs the exposed operations, which arrive after
    // the first frame.
    yield* term.type('/config')
    yield* frameMatching(frames, seen => seen.text.includes('/config') && seen.model.focus === 'composer', 'the slash row')
    yield* term.press('return')

    return { home, connection, term, frames, tui }
  })

describe('the config screen', () => {
  live(
    'lists what differs from the defaults, and narrows it with a typed filter',
    () =>
      Effect.gen(function* () {
        const { term, frames, tui } = yield* start(changed)

        const opened = yield* frameMatching(frames, shows, 'the config rows')
        assert.deepStrictEqual(keys(opened), ['approvals.mode', 'tui.mouse'], 'one row per changed setting, in the diff’s order')
        assert.match(opened.text, /Config · \w+ · 2/u, 'the title names the plugin the first row belongs to, and the count')
        assert.include(opened.text, '› approvals.mode')
        assert.include(opened.text, 'auto-edit · installation', 'a row says its value and the layer that set it')
        assert.include(opened.text, 'false · installation')
        assert.include(opened.text, '[u] Unset twice', 'a config write says it takes two presses')
        assert.include(opened.text, '/ filter', 'the filter key is on screen, not only in the help')
        yield* snapshot('config', opened)

        // `/` narrows the rows through `config.search`, which keeps only what is not the default.
        yield* term.type('/')
        yield* frameMatching(frames, seen => inScreen(seen) && screen(seen)?.filtering === true, 'the filter line')
        yield* term.type('mode')
        const narrowed = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('/ mode') && keys(seen).length === 1, 'the filtered rows')
        assert.deepStrictEqual(keys(narrowed), ['approvals.mode'], 'the typed query kept the one setting it matches')
        assert.match(narrowed.text, /Config · \w+ · 1/u, 'the count follows the filter')
        yield* snapshot('config-filtered', narrowed)

        // Esc clears the filter instead of closing the screen, so a mistyped query is one key from the whole list.
        yield* term.press('escape')
        const cleared = yield* frameMatching(frames, seen => shows(seen) && keys(seen).length === 2, 'the whole list again')
        assert.include(cleared.text, 'tui.mouse')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 2 s here, more when the machine is loaded.
    30_000,
  )

  live(
    'unsets the highlighted key after a second press, and the file loses it',
    () =>
      Effect.gen(function* () {
        const { home, term, frames, tui } = yield* start(changed)
        const opened = yield* frameMatching(frames, shows, 'the config rows')
        const [first, second] = keys(opened)
        assert.isDefined(first, 'the list starts on a row')
        assert.isDefined(second, 'and holds a second one')

        // One press asks, the second runs it: a config write is never one keystroke away.
        yield* term.type('u')
        const asked = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('press u again to run it'), 'the confirmation')
        assert.strictEqual(screen(asked)?.confirming?.row, first, 'the armed row is the highlighted one')
        // Any other key cancels, so a reader who moved on does not write: the row is still there, nothing armed.
        yield* term.type('j')
        const cancelled = yield* frameMatching(frames, seen => inScreen(seen) && !seen.text.includes('press u again'), 'the cancelled write')
        assert.isNull(screen(cancelled)?.confirming, 'moving to another row disarms the write')

        // Back on the first row, two presses take the key off the file and reload the list without it.
        yield* term.type('k')
        yield* frameMatching(frames, seen => inScreen(seen) && keys(seen)[0] === first, 'the first row again')
        yield* term.type('u')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('press u again to run it'), 'the confirmation again')
        yield* term.type('u')
        const done = yield* frameMatching(frames, seen => shows(seen) && keys(seen).length === 1, 'the list without the unset key')
        assert.deepStrictEqual(keys(done), [second], 'only the untouched setting is left')
        assert.match(done.text, /Config · \w+ · 1/u)

        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const document = yield* fs.readFileString(path.join(home, 'config.json'))
        const expected = first === 'tui.mouse' ? { approvals: { mode: 'auto-edit' } } : { tui: { mouse: false } }
        assert.deepStrictEqual(JSON.parse(document), expected, 'the installation file lost the key it unset')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 2 s here, more when the machine is loaded.
    30_000,
  )
})
