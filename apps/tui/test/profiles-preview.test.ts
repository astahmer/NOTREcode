import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, type Scope, Schema } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * Previewing a profile before switching to it: Enter on the Profiles screen runs the read-only `profiles.diff` and shows
 * the changed keys against the defaults in the result view, `u`/`d` still switch and reset, and Esc goes back to the list
 * with the choice untouched. Nothing is mocked: a real local runtime boots with the `config` built-in and the profile
 * files are ones a person would have written.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'profiles' && seen.model.overlay.rows.length > 0
const inResult = (seen: Seen) => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === 'profiles.diff'

/** Evidence next to the feature (golden rule 9), only with `NOTRECODE_SCREENSHOTS=1`. */
const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (process.env['NOTRECODE_SCREENSHOTS'] !== '1') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'e2-profiles')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}.txt`), `${seen.text.trimEnd()}\n`)
  })

const ActiveProfile = Schema.Struct({ active: Schema.NullOr(Schema.Struct({ name: Schema.String })) })

describe('profiles: preview before switching', () => {
  live(
    'Enter shows what the picked profile changes against the defaults, without switching to it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        // One profile that turns a built-in plugin on (a setting whose default is off), one that changes nothing.
        yield* fs.writeFileString(
          path.join(home, 'profiles', 'zed.json'),
          JSON.stringify({
            format: 'notrecode.profile',
            version: 1,
            name: 'zed',
            description: 'Zed setup',
            config: { plugins: { builtin: { budgets: { enabled: true } } } },
          }),
        )
        yield* fs.writeFileString(
          path.join(home, 'profiles', 'nought.json'),
          JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'nought', description: 'Nothing changed' }),
        )
        const connection = localConnection({
          home,
          project: null,
          config: true,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: 'none', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'a new-thread draft')

        yield* term.press('ctrl+p')
        yield* term.type('open profiles')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'Palette' && seen.text.includes('Open Profiles'), 'the Profiles palette row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the profile rows')
        assert.include(opened.text, '[⏎] Preview', 'Enter previews the highlighted profile')
        assert.include(opened.text, '[u] Use  [d] Defaults', 'the switching keys are still there')
        yield* record('screen-80x24', opened)

        // `zed` sorts last of the five rows (the built-in team sits before it): four steps down, then Enter runs the
        // read-only diff.
        yield* term.type('j')
        yield* term.type('j')
        yield* term.type('j')
        yield* term.type('j')
        yield* term.press('return')
        const preview = yield* frameMatching(frames, seen => inResult(seen) && seen.text.includes('budgets.enabled'), 'the diff for zed')
        yield* record('preview-80x24', preview)
        assert.include(preview.text, 'zed against the defaults: 1 plugin', 'the result names the profile, its base and how much it changes')
        assert.include(preview.text, 'plugin budgets.enabled = true', 'the changed key reads with its kind and its new value')
        assert.include(preview.text, 'was false', 'and with the default it replaces')
        assert.include(preview.text, '· default]', 'and the layer that default comes from')
        // Read-only: nothing about the installation moved.
        assert.isNull(
          Schema.decodeUnknownSync(ActiveProfile)(yield* connection.invokeEncoded('profiles.list', {})).active,
          'a preview does not switch the active profile',
        )

        // Esc goes back to the list, on the row it left from.
        yield* term.press('escape')
        const back = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('[⏎] Preview'), 'the list again')
        assert.include(back.text, '○ zed', 'still the same rows, and still not the active profile')
        assert.notInclude(back.text, '● zed')

        // A profile that changes no setting says so instead of showing an empty box: two up, past team.
        yield* term.type('k')
        yield* term.type('k')
        yield* term.press('return')
        const nothing = yield* frameMatching(frames, seen => inResult(seen) && seen.text.includes('no changes'), 'the empty diff')
        assert.include(nothing.text, 'nought against the defaults: no changes')
        yield* record('preview-empty-80x24', nothing)

        // The same two views at 120×40.
        yield* term.press('escape')
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the list at 120×40')
        yield* record('screen-120x40', wide)
        yield* term.type('j')
        yield* term.type('j')
        yield* term.press('return')
        const widePreview = yield* frameMatching(
          frames,
          seen => inResult(seen) && seen.model.width === 120 && seen.text.includes('budgets.enabled'),
          'the diff at 120×40',
        )
        assert.include(widePreview.text, 'budgets.enabled = true')
        yield* record('preview-120x40', widePreview)

        yield* term.press('escape', 'escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    45_000,
  )
})
