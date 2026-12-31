import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { activity, awaitEvent, runKind } from '@notrecode/runs/authoring'
import { type RunSummary, runsStart } from '@notrecode/runs/contracts'
import runsScreen from '@notrecode/runs/tui/runs'
import { localConnection } from '@notrecode/sdk'
import { Deferred, Effect, Fiber, Option, Queue, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Runs screen (V20, the TUI half of the web's Runs panel): every run `runs.list` holds, what each one waits on, its
 * timeline on Enter, and the keys a person has over a durable run — `p` pauses and `u` resumes one, `x` pressed twice
 * cancels one. Approving stays on the approval card, the one place that decision belongs.
 *
 * Nothing is mocked: three real run kinds are registered as a plugin, `runs.start` journals and drives them, and the
 * screen reads what the real plugin answers. A run parked on a durable event is what `waiting` looks like, a body whose
 * activity failed is what `failed` looks like, and a gated activity lets the test pause a live run, release it, and
 * resume the parked run it became.
 */

/**
 * A duration's width follows the wall clock ("9ms", then "12ms") and the renderer pads the row up to its border: after
 * the fold, the padding before the row's trailing border is restored to the row's own width, so the border never moves.
 */
const foldDurations = (line: string) => {
  const folded = line
    .replace(/\b\d+(?:\.\d+)?(?:ms|s|m\d{2}s)\b/gu, '<t>')
    // The offset column of a timeline entry is padded to its own width: fold it whole, so one more digit never moves it.
    .replace(/^([│ ]*│)\s*\+\S*/u, '$1 <t>')
  if (folded === line) return line
  return folded.replace(
    / *(│[│ ]*)$/u,
    (tail, border: string) => `${' '.repeat(Math.max(1, line.length - (folded.length - tail.length) - border.length))}${border}`,
  )
}

/** Ids and stamps are minted per run, so the snapshots keep the frame's shape with every moment and duration folded. */
const clean = (text: string) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    // A stamp the frame cut short still reads as a stamp: a row is one line, and the tail is what it drops.
    .replace(/\d{4}-\d{2}-\d{2}(?: \d[\d:…]*)?/gu, '<at>')
    .split('\n')
    .map(foldDurations)
    .join('\n')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-runs-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const screenOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'runs' ? seen.model.overlay : undefined)
const inScreen = (seen: Seen) => (screenOf(seen)?.rows.length ?? 0) > 0 && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)
const errorOf = (seen: Seen) => screenOf(seen)?.error ?? ''
const rowsOf = (seen: Seen) => screenOf(seen)?.rows ?? []

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The inbox off keeps the sidebar to what this test makes; the runs plugin is on in every profile. */
const config = { plugins: { builtin: { inbox: { enabled: false } } } }

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** The connection the TUI really drives, plus the operations it asked for: what a key press reached the kernel with. */
const recorded = (calls: Ref.Ref<ReadonlyArray<Call>>, sent: Queue.Queue<Call>, connection: ReturnType<typeof localConnection>) => ({
  ...connection,
  invokeEncoded: (operation: string, input: Schema.Json) => {
    const call = { operation, input }
    return connection.invokeEncoded(operation, input).pipe(
      Effect.tap(() => Ref.update(calls, all => [...all, call])),
      Effect.tap(() => Queue.offer(sent, call)),
    )
  },
})

const of = (calls: ReadonlyArray<Call>, operation: string) => calls.filter(call => call.operation === operation)

/**
 * The next call the TUI sends, waited on a queue and not by counting: a key goes through the loop, and the reload that
 * follows it is another call, so a count would race. Each call is taken in turn until the one asked for arrives.
 */
const sentUntil: (sent: Queue.Queue<Call>, operation: string) => Effect.Effect<Call> = (sent, operation) =>
  Effect.gen(function* () {
    const call = yield* Queue.take(sent)

    return call.operation === operation ? call : yield* sentUntil(sent, operation)
  }).pipe(
    Effect.timeoutOption('10 seconds'),
    Effect.flatMap(Option.match({ onNone: () => Effect.die(`the TUI never sent ${operation}`), onSome: Effect.succeed })),
  )

/**
 * Three real run kinds, and the two signals a test drives them with: `entered` says the gated activity started, so the
 * test pauses the run while it is really running, and `gate` releases it.
 */
const fixture = (signals: { readonly gate: Deferred.Deferred<void>; readonly entered: Queue.Queue<void> }) =>
  definePlugin({
    id: 'runs-fixture',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.hold',
        description: 'Parks on a durable event until someone signals it: what a waiting run waits on.',
        input: Schema.Struct({}),
        output: Schema.Struct({ released: Schema.Boolean }),
        run: () => Effect.map(awaitEvent('ship.approved'), () => ({ released: true })),
      }),
      ...runKind({
        kind: 'fixture.ship',
        description: 'Fails in an activity with a reason a person reads, so the run settles failed.',
        input: Schema.Struct({}),
        output: Schema.Struct({ shipped: Schema.Boolean }),
        run: () =>
          Effect.gen(function* () {
            yield* activity('ship', () => Effect.fail(new Error('exit status 3: the compiler rejected line 3')), {
              output: Schema.Struct({ shipped: Schema.Boolean }),
            })

            return { shipped: true }
          }),
      }),
      ...runKind({
        kind: 'fixture.gated',
        description: 'Waits on a gate the test opens, then finishes: a live run to pause and a parked one to resume.',
        input: Schema.Struct({}),
        output: Schema.Struct({ done: Schema.Boolean }),
        run: () =>
          Effect.gen(function* () {
            yield* activity(
              'gate',
              () => Effect.andThen(Queue.offer(signals.entered, undefined), Deferred.await(signals.gate).pipe(Effect.as({ opened: true }))),
              {
                output: Schema.Struct({ opened: Schema.Boolean }),
              },
            )
            yield* activity('finish', () => Effect.succeed({ done: true }), { output: Schema.Struct({ done: Schema.Boolean }) })

            return { done: true }
          }),
      }),
    ]),
  })

describe('the runs screen', () => {
  live(
    'lists the runs, reads one timeline, pauses and resumes a live run, and cancels a waiting one',
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        const entered = yield* Queue.unbounded<void>()
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const sent = yield* Queue.unbounded<Call>()
        const home = yield* scratchHome(config)
        const connection = recorded(
          calls,
          sent,
          localConnection({
            home,
            project: null,
            capabilities: ['models', 'agent-loop'],
            scripted: [{ text: ['Ready.'] }],
            plugins: [fixture({ gate, entered })],
          }),
        )
        yield* Effect.addFinalizer(() => connection.close)

        // Two runs seeded through the real engine: one parked on a durable event, one that failed in its activity.
        const held = yield* connection.invoke(runsStart, { kind: 'fixture.hold', input: {}, runId: 'run-held-waiting' })
        assert.strictEqual(held.state, 'waiting', 'runs.start returned once the run parked')
        const shipped = yield* connection.invoke(runsStart, { kind: 'fixture.ship', input: {}, runId: 'run-ship-failed' })
        assert.strictEqual(shipped.state, 'failed', 'the failing activity settled the run')

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, settled, 'the ready runtime')

        // `/runs` is a slash command like every other screen: the row names the screen and the operation it reads.
        yield* term.type('/runs')
        const slash = yield* frameMatching(frames, seen => seen.text.includes('/runs') && seen.model.focus === 'composer' && settled(seen), 'the slash row')
        assert.include(slash.text, 'Runs · runs.list', 'the slash list offers the screen, not only the raw operation')
        yield* term.press('return')

        // The list: newest first, the failed run before the waiting one, each row saying what it is doing.
        const listed = yield* frameMatching(frames, seen => inScreen(seen) && rowsOf(seen).length === 2, 'the run rows')
        assert.include(listed.text, 'Runs · 2')
        assert.include(listed.text, '✗ fixture.ship · failed', 'a failed run is marked on its row')
        assert.include(listed.text, '◐ fixture.hold · waiting', 'so is a run waiting on something')
        assert.include(listed.text, '[p] Pause  [u] Resume  [x] Stop twice', 'every key of the screen is in the footer')
        assert.notInclude(listed.text, 'Approve', 'approving stays on the approval card')
        const [shippedRow, heldRow] = rowsOf(listed)
        assert.include(shippedRow?.detail ?? '', 'exit status 3: the compiler rejected line 3', 'the row carries the reason the run failed')
        assert.include(shippedRow?.detail ?? '', 'run-ship', 'and the id a person pastes into `notre runs show`')
        assert.include(heldRow?.detail ?? '', 'Waiting for event ship.approved', 'a waiting run names what it waits on')
        assert.include(heldRow?.detail ?? '', 'since ', 'and since when it is waiting')
        yield* snapshot('runs', listed)

        // Enter reads the run's timeline: every journaled step oldest first, and the failure with its reason.
        yield* term.press('return')
        const timeline = yield* frameMatching(frames, seen => shows(seen, 'run run-ship-failed'), 'the failing run timeline')
        assert.include(
          timeline.text,
          'run run-ship-failed · fixture.ship · failed: Error: exit status 3',
          'the header names the run, its kind and why it stopped',
        )
        assert.include(timeline.text, 'activity ship · failed', 'the step that failed is an entry of its own')
        assert.include(timeline.text, 'state queued', 'the lifecycle is journaled too, oldest first')
        assert.include(timeline.text, '✗ ship failed 1× (exit-code)', 'the failures section keeps the reason apart')
        yield* snapshot('runs-timeline', timeline)
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the run list again')

        // A third run, live on a gate: `p` journals the pause while the run is really running.
        const starting = yield* Effect.forkScoped(
          Effect.ignore(connection.invokeEncoded('runs.start', { kind: 'fixture.gated', input: {}, runId: 'run-gated-pause' })),
        )
        yield* Queue.take(entered)
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer')
        yield* term.type('/runs')
        yield* term.press('return')
        const liveRows = yield* frameMatching(
          frames,
          seen => inScreen(seen) && rowsOf(seen).length === 3 && seen.text.includes('● fixture.gated · running'),
          'the live run',
        )
        yield* snapshot('runs-live', liveRows)
        yield* term.type('p')
        // The key goes through the loop, so the pause is what the test waits on before releasing the activity: the
        // boundary the run reaches next is where `runs.pause` takes effect.
        yield* sentUntil(sent, 'runs.pause')
        // The gate opens, the activity commits, and `runs.start` returns when the run parks at that boundary.
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(starting)

        // The parked run now reads `paused`, and `u` resumes it from its journal: it replays the gate and finishes.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer')
        yield* term.type('/runs')
        yield* term.press('return')
        const paused = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('◐ fixture.gated · paused'), 'the paused run')
        yield* snapshot('runs-paused', paused)
        yield* term.type('u')
        const resumed = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('✓ fixture.gated · completed'), 'the resumed run')
        yield* snapshot('runs-resumed', resumed)

        // `p` on a settled run answers with what a person can do instead: no silent frame, no dead end.
        yield* term.type('p')
        const refused = yield* frameMatching(frames, seen => errorOf(seen) !== '', 'the refusal under the list')
        assert.include(errorOf(refused), 'that run already settled as completed')
        assert.include(errorOf(refused), 'Enter shows what it did', 'the refusal names the next thing to press')
        yield* snapshot('runs-refused', refused)

        // `x` pressed twice cancels the waiting run: the first press arms, the second runs `runs.stop`.
        yield* term.press('down', 'down')
        yield* term.type('x')
        yield* frameMatching(frames, seen => seen.text.includes('any key cancels'), 'the cancel confirmation')
        yield* term.type('x')
        // The row turns cancelled on the run's event first; the re-read list then moves it to the top, as the most recently
        // updated run. Waiting for both keeps the wide frame below from catching the list before its re-read.
        const cancelled = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.text.includes('✗ fixture.hold · cancelled') && (rowsOf(seen)[0]?.label.includes('fixture.hold') ?? false),
          'the cancelled run, re-read to the top of the list',
        )
        const cancelledRow = rowsOf(cancelled).find(row => row.label.includes('fixture.hold'))
        assert.include(cancelledRow?.detail ?? '', 'run-held', 'the row still names the run it settled')

        // The wide frame is the second half of the screen's evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('runs-wide', wide)

        // The keys reached the kernel once each, with the run they act on and nothing else.
        const asked = yield* Ref.get(calls)
        assert.deepStrictEqual(of(asked, 'runs.pause'), [{ operation: 'runs.pause', input: { runId: 'run-gated-pause' } }])
        assert.deepStrictEqual(of(asked, 'runs.resume'), [{ operation: 'runs.resume', input: { runId: 'run-gated-pause' } }], 'one press, one resume')
        assert.deepStrictEqual(of(asked, 'runs.stop'), [{ operation: 'runs.stop', input: { runId: 'run-held-waiting' } }])
        assert.deepStrictEqual(of(asked, 'runs.timeline'), [{ operation: 'runs.timeline', input: { runId: 'run-ship-failed' } }])

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite, drives three real runs and the TUI's own loop: about 6 s here, more under load.
    90_000,
  )
})

/**
 * The row itself, without a runtime: a run parked on an approval or a timer says so, a settled one keeps its reason, and
 * the keys are the four a person has over a durable run — approving is not one of them, because the approval card is
 * where a decision belongs.
 */
describe('a run row', () => {
  const run = (change: Partial<RunSummary>): RunSummary => ({
    runId: 'run-held-waiting',
    kind: 'fixture.hold',
    threadId: null,
    state: 'waiting',
    reason: null,
    pendingApproval: null,
    pendingWait: { key: 'wait:1', kind: 'event', until: null, event: 'ship.approved' },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...change,
  })

  it('says what a run waits on, what a failed one carries, and offers no approve key', () => {
    const rows = runsScreen.rows([
      run({}),
      run({ runId: 'run-ship-failed', kind: 'fixture.ship', state: 'failed', pendingWait: null, reason: 'exit status 3: the compiler rejected line 3' }),
      run({
        runId: 'run-approval',
        state: 'waitingApproval',
        pendingWait: null,
        pendingApproval: { key: 'approval:1', reason: 'ship the release notes' },
      }),
      run({ runId: 'run-timer', pendingWait: { key: 'wait:2', kind: 'timer', until: 1_700_000_600_000, event: null } }),
    ])
    const [waiting, failed, approval, timer] = rows
    assert.strictEqual(rows.length, 4, 'one row per run, in the order runs.list answered')
    assert.strictEqual(waiting?.label, '◐ fixture.hold · waiting', 'the glyph and the state are on the label')
    assert.include(waiting?.detail ?? '', 'Waiting for event ship.approved', 'a waiting run names the event it waits for')
    assert.include(waiting?.detail ?? '', 'run-held · no thread · since 2023-11-14 22:13', 'and the id, the thread and the start')
    assert.include(failed?.detail ?? '', 'exit status 3: the compiler rejected line 3', 'a failed run carries its reason')
    assert.strictEqual(failed?.label, '✗ fixture.ship · failed')
    assert.include(approval?.detail ?? '', 'Waiting for approval: ship the release notes', 'an approval wait says whose decision it waits on')
    assert.include(timer?.detail ?? '', 'Waiting for timer until 2023-11-14 22:23', 'a durable timer says when it fires')
    assert.strictEqual(runsScreen.load.operation, 'runs.list')
    assert.deepStrictEqual(
      runsScreen.actions.map(action => action.key),
      ['return', 'p', 'u', 'x'],
      'Enter reads the timeline, p and u pause and resume, x twice cancels — and nothing approves',
    )
  })

  /** The action one key runs: a row-level key's refusal is the hint a person reads under the list. */
  const keyed = (key: string) => {
    const action = runsScreen.actions.find(candidate => candidate.key === key)
    if (action === undefined) throw new Error(`the runs screen offers no ${key}`)
    return action
  }

  /** The sentence a key refuses a row with: a key that acted instead of naming the next step fails the test. */
  const refusal = (key: string, row: NonNullable<ReturnType<typeof runsScreen.rows>[number]>) => {
    try {
      keyed(key).input(row)
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
    return `${key} acted on ${row.label} instead of naming the step that works`
  }

  it('sends a waiting run to cancel or to its approval card, never from one key to the other', () => {
    const rows = runsScreen.rows([
      run({}),
      run({
        runId: 'run-approval',
        threadId: 'ab12cd34-0000-4000-8000-000000000000',
        state: 'waitingApproval',
        pendingWait: null,
        pendingApproval: { key: 'approval:1', reason: 'ship the release notes' },
      }),
    ])
    const [waiting, approval] = rows
    if (waiting === undefined || approval === undefined) throw new Error('both rows are listed')

    // Neither key may send a person to the other one: `p` refused a waiting run by naming `u`, which refused it too.
    const pauseWaiting = refusal('p', waiting)
    const resumeWaiting = refusal('u', waiting)
    assert.notMatch(pauseWaiting, /\bu\b/u, 'p cannot send a waiting run to u, which refuses it as well')
    assert.notMatch(resumeWaiting, /p pauses/u, 'u cannot send a waiting run to p, which refuses it as well')
    assert.include(pauseWaiting, 'x twice', 'p names the one key that stops a waiting run')
    assert.include(resumeWaiting, 'x twice', 'so does u')

    // A run parked on an approval is unblocked by the card, not by a key of this screen, and the hint names its thread.
    const pauseApproval = refusal('p', approval)
    const resumeApproval = refusal('u', approval)
    assert.notMatch(pauseApproval, /\bu\b/u, 'p cannot send an approval wait to u')
    assert.notMatch(resumeApproval, /p pauses/u, 'u cannot send an approval wait to p')
    for (const hint of [pauseApproval, resumeApproval]) {
      assert.include(hint, 'answer the approval card in thread ab12cd34', 'the hint names the thread whose card decides it')
      assert.include(hint, 'x twice', 'and the key that cancels the wait')
    }

    // A run with no thread cannot name one: the hint still names the card, without inventing an id.
    const [orphan] = runsScreen.rows([
      run({ runId: 'run-orphan', state: 'waitingApproval', pendingWait: null, pendingApproval: { key: 'approval:2', reason: 'ship' } }),
    ])
    if (orphan === undefined) throw new Error('the orphan row is listed')
    assert.include(refusal('p', orphan), 'answer the approval card in its thread', 'no thread, no id: the card is still the step')

    // Enter reads the web Runs panel's own noun, so a person reads one action on both surfaces.
    assert.strictEqual(keyed('return').label, 'Open trace', 'Enter is the web panel button, word for word')
  })

  it('answers every key on the row that names no run with what starts one', () => {
    const [empty] = runsScreen.rows([])
    assert.strictEqual(empty?.label, '○ no runs recorded')
    assert.include(empty?.detail ?? '', 'nothing has run here yet', 'the empty screen names what starts a run')
    for (const action of runsScreen.actions) {
      if (empty === undefined) throw new Error('the empty list holds its row')
      assert.throws(() => action.input(empty), /nothing has run here yet/u, `${action.key} refuses on the row that names no run`)
    }
  })
})
