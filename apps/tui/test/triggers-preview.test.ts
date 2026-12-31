import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * Previewing a fire from the Triggers screen (EE17): one `p` press asks `triggers.runNow` with `dryRun: true`, which runs
 * the filter, loop, dedup and rate-limit checks and records what would happen without running the trigger's action. A dry
 * run changes nothing, so it asks nothing first. The result view names the outcome and the reason, the history keeps the
 * `dryRun` row, the action never ran, and `f` twice still fires for real. Nothing is mocked: the trigger is a real one whose action invokes a counting operation, and the
 * counter is read back through the same kernel the screen calls.
 */

/** What the trigger's action does when it really runs: it counts itself. */
const ranAction = defineOperation({
  id: 'fixture.ran',
  kind: 'mutation',
  description: 'Counts one run of a trigger action. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ runs: Schema.Int }),
})

/** The counter, read through the kernel: a preview leaves it at zero, a live fire makes it one. */
const ranCount = defineOperation({
  id: 'fixture.ranCount',
  kind: 'query',
  description: 'How many times the trigger action ran.',
  input: Schema.Struct({}),
  output: Schema.Struct({ runs: Schema.Int }),
})

/** One plugin, both operations: the action the trigger invokes, and the read the test asserts through. */
const counter = (runs: Ref.Ref<number>) =>
  definePlugin({
    id: 'triggers-preview-fixture',
    version: '0.1.0',
    operations: [ranAction, ranCount],
    setup: Effect.succeed([
      contribute(ranAction).impl({
        name: 'count',
        run: () =>
          Effect.map(
            Ref.updateAndGet(runs, previous => previous + 1),
            runs => ({ runs }),
          ),
      }),
      contribute(ranCount).impl({ name: 'read', run: () => Effect.map(Ref.get(runs), runs => ({ runs })) }),
    ]),
  })

/** Frames are evidence (golden rule 9): written only with `NOTRECODE_SCREENSHOTS=1`, into this order's own folder. */
const recording = process.env['NOTRECODE_SCREENSHOTS'] === '1'

const record = (name: string, note: string, seen: Seen) =>
  Effect.gen(function* () {
    if (!recording) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'e2-triggers-preview')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}-${seen.model.width}x${seen.model.height}.txt`), `$ ${note}\n\n${seen.text.trimEnd()}\n`)
  })

const snapshot = (name: string, note: string, seen: Seen) =>
  Effect.andThen(
    record(name, note, seen),
    Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`)),
  )

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'triggers' && settled(seen)
const armedWith = (seen: Seen, key: string) => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === key
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)
const errorOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'triggers' ? seen.model.overlay.error : '')

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false } } } }

describe('previewing a trigger fire from the triggers screen', () => {
  live(
    'p once previews the fire (dryRun and why), the history keeps it, the action never ran, and f twice still fires it',
    () =>
      Effect.gen(function* () {
        const runs = yield* Ref.make(0)
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [counter(runs)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        // A real trigger whose action invokes the counting operation: a fire that runs it is visible through the kernel.
        const created = yield* connection.invokeEncoded('triggers.create', {
          name: 'post',
          source: { type: 'timer', config: { after: '1h' } },
          action: { _tag: 'Invoke', operation: 'fixture.ran', input: {} },
          enabled: true,
        })
        const trigger = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(created)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/triggers')
        yield* term.press('return')
        const opened = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length === 1,
          'the trigger row',
        )
        assert.include(opened.text, '● post')
        assert.include(opened.text, 'never ran', 'the trigger has not run yet')
        assert.include(opened.text, '[f] Run now twice', 'the live fire keeps its key')

        // Six keys do not fit one 80-column footer, so `?` is where the screen says all of them: preview is listed there.
        yield* term.type('?')
        const help = yield* frameMatching(frames, seen => seen.model.overlay._tag === 'Help' && seen.text.includes('Preview'), 'the keys page')
        assert.include(help.text, 'keys · Triggers · this screen')
        assert.include(help.text, 'Run now twice')
        assert.notInclude(help.text, 'Preview twice', 'a dry run changes nothing, so preview asks nothing first')
        yield* snapshot('triggers-preview-keys', '? on the triggers row: every key the screen binds, the preview among them', help)
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length === 1, 'the row again')

        // `p` previews in one press: `triggers.runNow` with `dryRun: true`, which records what would happen.
        yield* term.type('p')
        const preview = yield* frameMatching(frames, seen => shows(seen, 'dryRun'), 'the preview result')
        assert.include(preview.text, 'triggers.runNow', 'the result names the operation it ran')
        assert.include(preview.text, 'preview · dryRun', 'the outcome is named as a preview, not as a fire that ran')
        assert.include(preview.text, 'would run on timer: test fire', 'and the pipeline says what it would have done')
        assert.include(preview.text, 'test fire', 'with the event summary it was given')
        yield* snapshot('triggers-preview', 'p once: triggers.runNow with dryRun: true answers the outcome and the reason, the action unrun', preview)

        // The action never ran: the counter the trigger's own action increments is still zero.
        const afterPreview = yield* connection.invoke(ranCount, {})
        assert.strictEqual(afterPreview.runs, 0, 'a preview records the decision without running the action')

        // Back on the list, the row still counts no fire: a preview is history, not a fire.
        yield* term.press('escape')
        const listed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rowKey === trigger.id && seen.text.includes('never ran'),
          'the row after the preview',
        )
        assert.include(listed.text, 'never ran')
        yield* snapshot('triggers-preview-row', 'back on the list: a preview is history, not a fire', listed)

        // Enter shows the history: the pipeline recorded the dryRun row with its reason.
        yield* term.press('return')
        const history = yield* frameMatching(frames, seen => shows(seen, 'dryRun · just now · would run on'), 'the recorded preview')
        assert.include(history.text, 'triggers.history')
        assert.include(history.text, 'test fire')
        yield* snapshot('triggers-preview-history', 'Enter: triggers.history keeps the dryRun row with its reason', history)

        // `f` twice still fires it for real: the outcome is `fired` and the action ran once.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen), 'the list again')
        yield* term.type('f')
        yield* frameMatching(frames, seen => armedWith(seen, 'f'), 'the armed fire')
        yield* term.type('f')
        const fired = yield* frameMatching(frames, seen => shows(seen, 'fired · timer: test fire'), 'the live fire')
        assert.notInclude(fired.text, 'preview ·', 'a live fire is not formatted as a preview')
        const afterFire = yield* connection.invoke(ranCount, {})
        assert.strictEqual(afterFire.runs, 1, 'only the live fire ran the action')

        // The row counts the one fire the live press made; the preview is not one of them.
        yield* term.press('escape')
        const counted = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('1 run · last just now'), 'the row with its single fire')
        assert.notInclude(counted.text, '2 fires')
        yield* snapshot('triggers-preview-fired', 'f twice on the same row: only the live fire ran the action', counted)

        // Every key and its label do not fit the footer: the overlay gives it 86 columns and six labels need 108, so
        // preview asking a second press pushed `[x] Remove` off it. One press frees six columns and Remove is back.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        assert.include(wide.text, '[p] Preview  [x]', 'preview asks nothing, so Remove keeps its key on the footer')
        yield* snapshot('triggers-preview-wide', 'the same row at 120×40: preview is one press, so [x] Remove is back on the footer', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and the triggers plugin and runs the TUI's real loop: about 4 s here.
    30_000,
  )

  live(
    'on the row that names no trigger, p once says what to do and previews nothing at all',
    () =>
      Effect.gen(function* () {
        const runs = yield* Ref.make(0)
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null, capabilities: ['models', 'agent-loop'], plugins: [counter(runs)] })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
        yield* frameMatching(frames, settled, 'the ready runtime')

        yield* term.type('/triggers')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('No trigger yet'), 'the empty row')

        // One press runs the shared guard, which answers in words instead of a decoder: nothing is previewed.
        yield* term.type('p')
        const answered = yield* frameMatching(frames, seen => inScreen(seen) && errorOf(seen) !== '', 'the answer under the list')
        const said = errorOf(answered)
        assert.notInclude(said, 'SchemaError', 'the answer is the guard’s own sentence, not the decoder talking')
        assert.include(said, 'no trigger', 'it says there is no trigger to preview')
        assert.include(said, 'notre triggers create', 'and names the command that makes one')
        yield* snapshot('triggers-preview-empty', 'p once with no trigger: the shared guard answers, nothing is previewed', answered)

        // Nothing was previewed, nothing was recorded, nothing ran.
        assert.deepStrictEqual(yield* connection.invokeEncoded('triggers.list', {}), [], 'no trigger exists')
        assert.deepStrictEqual(yield* connection.invokeEncoded('triggers.history', {}), [], 'and no fire was recorded')
        assert.strictEqual((yield* connection.invoke(ranCount, {})).runs, 0, 'the action never ran')
        assert.notStrictEqual(opened.model.overlay._tag, 'OpResult')
      }),
    20_000,
  )
})
