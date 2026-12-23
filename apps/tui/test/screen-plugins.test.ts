import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Plugins screen (`plans/work/ui-parity.md` T2.2): every plugin grouped by whether it serves, `i` for one plugin's detail,
 * `c` to configure it, `e` / `x` to switch it on or off after a second press, and `r` to serve a version the plugin
 * history lists. Nothing is mocked: the rows come from the real `plugins.list` and `plugins.history` of this
 * installation, disabling one writes its config and unloads it live, and a revert writes the version's files back to
 * disk, which reading the file back proves.
 */

/**
 * The frame as the snapshot keeps it: the enabled total and every row's operation count masked, because each new
 * built-in or operation moves them and the rows themselves are what this screen is. The mask is always `##`; the
 * enabled total's border absorbs its width, and a row count trades its digits for spaces so the column stays put.
 */
const stable = (text: string) =>
  text
    .replace(/(Plugins · enabled · )(\d+ ─*)/u, (_match, head: string, tail: string) => `${head}## ${'─'.repeat(tail.length - 3)}`)
    .replace(
      /(\d+) (ops?)\b( *)/gu,
      (_match, digits: string, unit: string, spaces: string) => `## ${unit}${' '.repeat(Math.max(0, spaces.length + digits.length - 2))}`,
    )

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(stable(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const screenOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'plugins' ? seen.model.overlay : undefined)
const inScreen = (seen: Seen) => (screenOf(seen)?.rows.length ?? 0) > 0 && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)
const versions = (seen: Seen) => (screenOf(seen)?.rows ?? []).filter(row => row.section === 'versions')

/** A real clock: the TUI's own frames are the signal a wait needs, so a timer here only ever bounds a failure. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Selecting a row is what an action reads: walk to `id` by the keys the screen offers. */
const moveTo =
  (frames: { readonly latest: Effect.Effect<Seen | null> }, press: (key: string) => Effect.Effect<void>) =>
  (id: string): Effect.Effect<ReturnType<typeof screenOf>> =>
    Effect.gen(function* () {
      // The catalog is the list, and it grows (a distribution ships around 130 plugins today): the walk is bounded by the
      // rows a screen draws, not by a number that used to be larger than any list.
      for (let step = 0; step < 400; step++) {
        const current = screenOf(yield* frameMatching(frames, inScreen, 'the screen'))
        if (current === undefined) return yield* Effect.die(new Error('left the plugins screen'))
        const target = current.rows.findIndex(row => row.key === id)
        if (target === -1) return yield* Effect.die(new Error(`no ${id} row on the plugins screen`))
        if (target === current.index) return current
        const index = current.index
        yield* press(target > index ? 'down' : 'up')
        yield* frameMatching(frames, seen => screenOf(seen) !== undefined && screenOf(seen)?.index !== index, 'the moved selection')
      }
      return yield* Effect.die(new Error(`could not reach ${id} on the plugins screen`))
    })

/**
 * A plugin file with a version of its own: `hello.plugin.ts` in the installation's plugin directory, the file
 * `plugins.history` records and `plugins.revert` writes back.
 */
const pluginFile = (version: string) => `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'

const hello = defineOperation({ id: 'hello.say', kind: 'query', description: 'Says hello.', input: Schema.Struct({}), output: Schema.String })

export default definePlugin({
  id: 'hello',
  version: '${version}',
  operations: [hello],
  setup: Effect.succeed([contribute(hello).impl({ name: 'hello', run: () => Effect.succeed('${version}') })]),
})
`

describe('the plugins screen', () => {
  live(
    'lists the plugins by status, shows one plugin in detail, and disables then enables one after a second press',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frames.booted
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/plugins')
        yield* term.press('return')
        const opened = yield* frameMatching(
          frames,
          seen => inScreen(seen) && (screenOf(seen)?.rows.some(row => row.key === 'health') ?? false),
          'the plugin rows',
        )
        const rows = screenOf(opened)?.rows ?? []
        assert.isAbove(rows.length, 3, 'the real installation lists its built-ins')
        assert.include(opened.text, 'Plugins · enabled', 'the title names the group Tab is in')
        assert.include(opened.text, '● threads', 'a serving plugin reads by its name')
        assert.include(opened.text, '○ inbox', 'a plugin configured off reads hollow')
        assert.include(opened.text, '[i] Info  [e] Enable twice  [x] Disable twice  [c] Config  [esc] close')
        const keys = rows.map(row => row.key)
        for (const key of ['threads', 'models', 'usage', 'mcp']) assert.isTrue(keys.includes(key), `${key} is one of the plugins`)
        yield* snapshot('plugins', opened)

        const walk = moveTo(frames, key => term.press(key))
        yield* walk('health')
        yield* term.type('i')
        const info = yield* frameMatching(frames, seen => shows(seen, 'plugins.info'), 'the plugin detail')
        assert.include(info.text, 'health', 'the detail names what it serves')
        assert.include(info.text, 'serves:')
        assert.include(info.text, 'settings: installation')
        yield* snapshot('plugins-info', info)

        // Esc returns to the screen; `x` arms a disable and only the second press runs it, which unloads the plugin live.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* walk('health')
        yield* term.type('x')
        const armed = yield* frameMatching(frames, seen => screenOf(seen)?.confirming?.action === 'x', 'the armed disable')
        assert.include(armed.text, 'press x again to run it')
        yield* snapshot('plugins-armed', armed)
        yield* term.type('x')
        const disabled = yield* frameMatching(
          frames,
          seen => screenOf(seen)?.rows.some(row => row.key === 'health' && row.section === 'disabled') === true,
          'the disabled plugin row',
        )
        assert.include(disabled.text, '○ health', 'the reloaded rows read the plugin as configured off')
        yield* snapshot('plugins-disabled', disabled)

        // `e` on the same row enables it again: a second press writes the config back and the row serves again.
        yield* walk('health')
        yield* term.type('e')
        yield* frameMatching(frames, seen => screenOf(seen)?.confirming?.action === 'e', 'the armed enable')
        yield* term.type('e')
        const enabled = yield* frameMatching(
          frames,
          seen => screenOf(seen)?.rows.some(row => row.key === 'health' && row.section === 'enabled') === true,
          'the enabled plugin row',
        )
        assert.include(enabled.text, '● health')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and the real plugin manager, then reloads the generation twice: about 3 s here.
    30_000,
  )

  live(
    'configures the plugin under the cursor, and reverts to a version the plugin history lists after a second press',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* scratchHome({})
        // A plugin file of its own, so this installation has a version to go back to: the first one serves at boot.
        const file = path.join(home, 'plugins', 'hello.plugin.ts')
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFileString(file, pluginFile('1.0.0'))

        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          // Plugin files load and are watched, exactly as `notre` boots them: a version only exists for a file.
          pluginLoad: 'watch',
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frames.booted
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/plugins')
        yield* term.press('return')
        yield* frameMatching(
          frames,
          seen => inScreen(seen) && (screenOf(seen)?.rows.some(row => row.key === 'hello' && row.section === 'enabled') ?? false),
          'the plugin file loaded at boot',
        )
        const walk = moveTo(frames, key => term.press(key))

        // `c` opens `plugins.configure` on the row under the cursor, its id already filled in: the person edits the
        // config and presses Enter, so the terminal writes nothing here.
        yield* walk('hello')
        yield* term.type('c')
        const form = yield* frameMatching(frames, seen => seen.model.overlay._tag === 'OpForm' && settled(seen), 'the configure form')
        assert.include(form.text, 'plugins.configure', 'the form names the operation it will run')
        assert.include(form.text, '{"id":"hello","config":null}', 'the highlighted plugin id is the one it configures')
        yield* snapshot('plugins-configure', form)
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')

        // A new version of the same file: the host watches the directory, so the second entry lands in the history
        // without a restart, and the screen lists both versions.
        yield* fs.writeFileString(file, pluginFile('1.1.0'))
        const reloaded = yield* frameMatching(frames, seen => versions(seen).length >= 2, 'the two versions of hello.plugin.ts')
        const listed = versions(reloaded)
        assert.include(listed[0]?.label ?? '', '● #', 'the newest version is the one serving')
        assert.include(listed[0]?.detail ?? '', 'hello.plugin.ts', 'a version names the file it holds')
        yield* snapshot('plugins-versions', reloaded)

        // The older version is a row of its own: `r` on it lists what it will do and waits for the second press.
        const older = listed.at(-1)
        assert.isDefined(older)
        yield* walk(older?.key ?? '')
        yield* term.type('r')
        const armed = yield* frameMatching(frames, seen => screenOf(seen)?.confirming?.action === 'r', 'the armed revert')
        assert.include(armed.text, 'press r again to run it')
        assert.include(armed.text, older?.label ?? '', 'the row under the cursor names the version it will serve')
        yield* snapshot('plugins-revert-armed', armed)
        yield* term.type('r')

        // The revert serves that version again and writes its files back: the history holds the version it left, and
        // the plugin file on disk is the older one only a revert can produce.
        const reverted = yield* frameMatching(
          frames,
          seen => versions(seen).some(row => row.label.includes('reverted')) && versions(seen).length > listed.length,
          'the version the revert left behind',
        )
        assert.include(versions(reverted)[0]?.label ?? '', '● #', 'a new entry serves the older content')
        assert.include(reverted.text, '1.0.0', 'the plugin serves the version the history listed')
        assert.strictEqual(yield* fs.readFileString(file), pluginFile('1.0.0'), 'restoreFiles wrote the version back to disk')
        yield* snapshot('plugins-reverted', reverted)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime, then watches the plugin directory twice (one edit, one revert): about 5 s here.
    40_000,
  )
})
