import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Path, type Scope, Schema } from 'effect'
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
 * The Profiles screen (`profiles.tui` from `@notrecode/config`): the palette's way into the same read `notre profile list`
 * prints, with `u` switching and `d` going back to the defaults. Nothing is mocked: a real local runtime boots with the
 * `config` built-in, the profile file is one a person would have written, and the switch applies through `LiveConfig`
 * while the TUI keeps the thread it has open.
 */

/** The thread screen, the profiles screen, and the plugin the profile turns on: off until the switch. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'config', 'budgets'])

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'profiles' && seen.model.overlay.rows.length > 0
const screenRows = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.map(row => row.label) : [])

const ActiveProfile = Schema.Struct({ active: Schema.NullOr(Schema.Struct({ name: Schema.String })) })

describe('the profiles screen', () => {
  live(
    'switches the profile from the palette while a thread is open, and the plugin it turns on loads live',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'profiles', 'mine.json'),
          JSON.stringify({
            format: 'notrecode.profile',
            version: 1,
            name: 'mine',
            description: "Mine's setup",
            config: { plugins: { builtin: { budgets: { enabled: true } } } },
          }),
        )
        // `config: true` is what a full local client boots (the TUI): `profiles.*` and the settings registry.
        const connection = yield* bootedConnection({
          home,
          project: null,
          config: true,
          onlyBuiltins: builtins,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: 'none', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'a new-thread draft')

        // A thread open before the switch: it must still be the open thread afterwards, with its messages.
        yield* term.type('hello')
        yield* term.press('return')
        const ran = yield* frameMatching(
          frames,
          seen => settled(seen) && seen.model.run === null && seen.model.selected !== null && seen.model.messages.length > 0,
          'the first turn to end',
        )
        const thread = ran.model.selected
        assert.isAbove(ran.model.messages.length, 0, 'the turn left a message on the thread')

        // The palette lists the screen without loading it, then Enter opens it through `profiles.list`.
        yield* term.press('ctrl+p')
        yield* term.type('open profiles')
        const palette = yield* frameMatching(
          frames,
          seen => seen.model.overlay._tag === 'Palette' && seen.text.includes('Open Profiles'),
          'the Profiles palette row',
        )
        assert.include(palette.text, 'profiles.list', 'the row names the operation it loads')
        assert.match(palette.text, /› Open Profiles/u, 'the row the query ranks first is the screen, not a profiles.* operation')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the profile rows')
        assert.include(opened.text, 'Profiles · 4', 'the built-ins and the one on disk, active one included')
        assert.include(opened.text, '○ mine')
        assert.include(opened.text, 'home · Mine', 'a row says where its profile comes from: mine lives in the home')
        assert.include(opened.text, '○ full')
        assert.include(opened.text, 'builtin')
        assert.include(opened.text, '[u] Use  [d] Defaults  [esc] close')
        assert.deepStrictEqual(screenRows(opened), ['○ full', '○ mine', '○ minimal', '○ team'], 'sorted by name, so a switch is one key away')

        // The rows are sorted, so `mine` is the second one: one key away, as the screen says.
        yield* term.press('down')
        // `u` writes profile.default through `profiles.use`, and the answer names what changed.
        yield* term.type('u')
        const used = yield* frameMatching(
          frames,
          seen => seen.model.overlay._tag === 'OpResult' && seen.text.includes('profile.default = mine'),
          'the switch result',
        )
        assert.include(used.text, 'mine applies from now on')
        assert.strictEqual(Schema.decodeUnknownSync(ActiveProfile)(yield* connection.invokeEncoded('profiles.list', {})).active?.name, 'mine')

        // Live: the generation swapped in the plugin the profile enables, without a restart and without losing the thread.
        const switched = yield* frameMatching(
          frames,
          seen => settled(seen) && (seen.model.tools ?? []).some(tool => tool.operation === 'budgets.status'),
          'budgets.status in the palette catalog after the switch',
        )
        assert.strictEqual(switched.model.selected, thread, 'the thread stays open through the generation swap')
        assert.isAbove(switched.model.messages.length, 0, 'its messages are still there')
        assert.include(switched.model.me, 'local', 'the connection was not rebuilt')

        // Esc goes back to the screen (reloaded: the active marker moved) and a second Esc closes it.
        yield* term.press('escape')
        const reloaded = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('● mine'), 'the reloaded rows with mine active')
        assert.include(reloaded.text, 'Profiles · 4')
        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    45_000,
  )
})
