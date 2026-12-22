import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Schedule, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, type Seen } from './harness.ts'
import { frameMatching, liveFrameMatching } from './screen-frames.ts'

/**
 * The Setup screen (the TUI half of the first-run checklist): `/setup` lists what `onboarding.status` answers — the
 * installation's own steps (trust the project, connect a model, explain the repo) and each enabled plugin's — with
 * the shared status words, the command that finishes a step, Enter to run the step's own fixing operation where it is a
 * plain call, and `s`/`o` to leave a step alone or offer it again. Nothing is mocked: the real plugin-manager answers,
 * and the real trust operation is what the trust step runs.
 *
 * A step that needs a terminal or a browser (a CLI login, a choice of model) is never faked from the TUI: Enter shows
 * what is left with the command each one takes.
 */

/** The screenshots keep the frame's shape: the scratch root a step prints is folded to `<root>`. */
const snapshot = (root: string, name: string, seen: Seen) =>
  Effect.promise(() =>
    expect(seen.text.replaceAll(root, '<root>')).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`),
  )

const settled = (seen: Seen) => seen.model.connection === 'ready'
const screenOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'setup' ? seen.model.overlay : undefined)
const inScreen = (seen: Seen) => (screenOf(seen)?.rows.length ?? 0) > 0 && settled(seen)
const shows = (seen: Seen, operation: string) => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The checklist's own record of the steps the user left alone, keyed `<plugin>/<step>`. */
const Onboarding = Schema.Struct({ skipped: Schema.Array(Schema.String) })
const readOnboarding = Schema.decodeUnknownSync(Schema.fromJsonString(Onboarding))

/**
 * A fresh installation home and a project whose `.notrecode/` something would load from, so trust is the first thing the
 * checklist asks for: an empty directory loads nothing, and is trusted without asking.
 */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-tui-setup-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(path.join(project, '.notrecode'), { recursive: true })
  yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin: { inbox: { enabled: false } } } }))
  yield* fs.writeFileString(path.join(project, '.notrecode', 'config.json'), '{}')

  return { root, home, project }
})

describe('the setup screen', () => {
  live(
    'lists the steps the installation still owes, runs the trust step in place, and skips then offers a step again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const connection = localConnection({ home: dirs.home, project: dirs.project, capabilities: ['models', 'agent-loop'] })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame, onLive: frames.markLive }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        const skippedSteps = Effect.map(fs.readFileString(path.join(dirs.home, 'onboarding.json')), text => readOnboarding(text).skipped)
        /** Waits on the skip record itself, not only the frame: the frame can land before the file read beside it under load. */
        const skippedStepsWhen = (predicate: (steps: ReadonlyArray<string>) => boolean) =>
          skippedSteps.pipe(Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: predicate, times: 400 }))

        /** Moves the selection onto the row of one step, from wherever it is. */
        const select = (id: string) =>
          Effect.gen(function* () {
            const seen = yield* frameMatching(frames, inScreen, 'the setup screen')
            const rows = screenOf(seen)?.rows ?? []
            const row = rows.findIndex(each => each.key === id)
            assert.notStrictEqual(row, -1, `the checklist holds ${id}`)
            const from = screenOf(seen)?.index ?? 0
            if (row !== from) yield* term.press(...Array.from({ length: Math.abs(row - from) }, () => (row > from ? 'down' : 'up')))
            yield* frameMatching(frames, current => (screenOf(current)?.index ?? -1) === row, `the ${id} row selected`)
          })

        const open = Effect.gen(function* () {
          yield* term.type('/setup')
          yield* frameMatching(frames, seen => seen.text.includes('/setup') && seen.model.focus === 'composer', 'the slash row')
          yield* term.press('return')
          return yield* frameMatching(frames, inScreen, 'the setup screen')
        })

        // The app code's first answer is the event, not a poll: the shell drawn before it has no connection yet.
        yield* liveFrameMatching(frames, seen => settled(seen) && seen.text.includes('no threads yet'), 'the ready runtime')
        const shown = yield* open

        // The installation's own steps come first, each with the shared status words and its next move.
        assert.include(shown.text, 'Setup ·', 'the header counts the steps this checklist holds')
        assert.include(shown.text, '! needs setup Trust this project', 'an untrusted project is the first step it asks')
        assert.include(shown.text, 'Explain this repo', 'the checklist ends with the first task')
        assert.include(shown.text, '! needs setup Add an API-key model a', 'the model account it could add')
        assert.include(shown.text, 'harness · notre trust', "a row names the step's own plugin and the command that finishes it")
        assert.include(shown.text, '[⏎] Run the step twice  [s] Skip  [o] Offer again  [esc] close', 'every key the screen answers is in the footer')
        yield* snapshot(dirs.root, 'setup', shown)

        // Enter runs the trust step's own fixing operation: `trust.grant` takes an explicit confirm, so the second press
        // is the person's, the same guard the CLI asks for.
        yield* select('harness/trust')
        yield* term.press('return')
        yield* frameMatching(frames, seen => seen.text.includes('any key cancels'), 'the trust confirmation')
        yield* term.press('return')
        const ran = yield* frameMatching(frames, seen => shows(seen, 'tools.call'), 'the trust answer')
        assert.include(ran.text, 'tools.call', 'the answer is the step operation the screen ran')
        // SAFETY: `trust.status` answers `{ status: 'trusted' | 'untrusted' | 'changed' }`; this test reads that one field.
        const trust = (yield* connection.invokeEncoded('trust.status', { project: dirs.project })) as { readonly status: string }
        assert.strictEqual(trust.status, 'trusted', 'the trust step ran the real operation')

        // Back to the checklist after a fresh open: the step it just ran reads done.
        yield* term.press('escape', 'escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer')
        const afterTrust = yield* open
        assert.include(afterTrust.text, '✓ done Trust this project', 'the step it ran is done')
        assert.include(afterTrust.text, '! needs setup Explain this repo')

        // `s` leaves a step alone: one press, and the row says so; `onboarding.skip` is what recorded it.
        yield* select('harness/model-account')
        yield* term.type('s')
        const skipped = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('· skipped Add an API-key model a'), 'the skipped row')
        assert.deepStrictEqual(
          yield* skippedStepsWhen(steps => steps.length === 1 && steps[0] === 'harness/model-account'),
          ['harness/model-account'],
          'skipping invoked onboarding.skip once',
        )
        yield* snapshot(dirs.root, 'setup-skipped', skipped)

        // `o` offers it again: the row is back to what the check answers, and nothing claims the step is done.
        yield* term.type('o')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('! needs setup Add an API-key model a'), 'the offered-again row')
        assert.deepStrictEqual(yield* skippedStepsWhen(steps => steps.length === 0), [], 'offering a step again cleared the skip')

        // Enter on a step that needs a terminal shows what is left, with the command each one takes.
        yield* select('harness/first-thread')
        yield* term.press('return', 'return')
        const left = yield* frameMatching(frames, seen => shows(seen, 'tools.call') && seen.text.includes('steps left'), 'what is left')
        yield* snapshot(dirs.root, 'setup-left', left)
        // The picked step's own command is in that list: `first-thread` is the sixth of eight, so read to the end.
        yield* term.press('end')
        // The first task's command runs it from a terminal: Explain this repo (owner round 37).
        const end = yield* frameMatching(frames, seen => seen.text.includes('next: notre onboarding explain-repo'), "the picked step's command")
        assert.include(end.text, 'changes nothing', 'the hint says the first task is read-only')

        // The same checklist at a wider terminal: both sizes are the recorded evidence.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the checklist again')
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot(dirs.root, 'setup-wide', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
