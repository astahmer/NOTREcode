import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type TraceDetail, type TraceSummary, tracesGet, tracesList } from '@notrecode/tracing/contracts'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * The Traces and Decisions screens: the observability plugin's own `tui/traces` and `tui/decisions` modules, opened
 * through their `/slash` names in the real TUI loop, over a real kernel. `/traces` lists what the trace store kept and
 * `s` shows the picked trace's span tree; `/decisions` lists the guard verdicts the ring recorded. The frames here are
 * the screens' only rendering proof: span names, ids and counts only, never a payload.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** One stored trace per shape a row shows: a failing run, then a plain read. */
const traces: ReadonlyArray<TraceSummary> = [
  {
    traceId: 'tr-2',
    name: 'op agent.turn',
    operationId: 'agent.turn',
    startedAt: 1_700_000_002_000,
    durationMs: 1_240.5,
    spans: 3,
    errors: 1,
    correlationId: 'c-2',
    thread: 'th-1',
    runId: 'run-1',
    planIdentity: null,
  },
  {
    traceId: 'tr-1',
    name: 'op threads.list',
    operationId: 'threads.list',
    startedAt: 1_700_000_001_000,
    durationMs: 3.2,
    spans: 1,
    errors: 0,
    correlationId: 'c-1',
    thread: null,
    runId: null,
    planIdentity: null,
  },
]

/** The failing trace as `traces.get` answers it: three spans, two levels deep, one of them failed. */
const detail = (traceId: string): TraceDetail => ({
  ...(traces.find(trace => trace.traceId === traceId) ?? traces[0]!),
  tree: [
    {
      spanId: 's1',
      parentSpanId: null,
      name: 'op agent.turn',
      status: 'ok',
      startedAt: 1_700_000_002_000,
      offsetMs: 0,
      durationMs: 1_240.5,
      depth: 0,
      indent: '',
      attributes: {},
    },
    {
      spanId: 's2',
      parentSpanId: 's1',
      name: 'op models.call',
      status: 'ok',
      startedAt: 1_700_000_002_012,
      offsetMs: 12,
      durationMs: 900.25,
      depth: 1,
      indent: '  ',
      attributes: {},
    },
    {
      spanId: 's3',
      parentSpanId: 's2',
      name: 'op usage.record',
      status: 'error',
      startedAt: 1_700_000_002_950,
      offsetMs: 950,
      durationMs: 0.4,
      depth: 2,
      indent: '    ',
      attributes: {},
    },
  ],
})

/** The real contracts, with an implementation that answers the samples above and records what the TUI really sent. */
const storeFixture = (calls: Ref.Ref<ReadonlyArray<Call>>) => {
  const record = (operation: string, input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'traces-fixture',
    version: '0.1.0',
    operations: [tracesList, tracesGet],
    setup: Effect.succeed([
      contribute(tracesList).impl({
        name: 'traces-fixture',
        run: input => Effect.andThen(record('traces.list', input), Effect.succeed({ traces })),
      }),
      contribute(tracesGet).impl({
        name: 'traces-fixture',
        run: input => Effect.andThen(record('traces.get', input), Effect.succeed(detail(input.traceId))),
      }),
    ]),
  })
}

const publish = defineOperation({
  id: 'fixture.publish',
  kind: 'mutation',
  description: 'Publishes the fixture. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ published: Schema.Boolean }),
})

/**
 * One operation a guard refuses: calling it is what records a decision, so `/decisions` reads a verdict the real
 * kernel and the real ring really took, not a row a test wrote.
 */
const guardFixture = definePlugin({
  id: 'guard-fixture',
  version: '0.1.0',
  operations: [publish],
  setup: Effect.succeed([
    contribute(publish).impl({ name: 'guard-fixture', run: () => Effect.succeed({ published: true }) }),
    contribute(publish).admit({ name: 'no-agent-publish', guard: () => Effect.succeed(Verdict.deny('a person publishes: ask the user to run it')) }),
  ]),
})

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (id: string) => (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === id && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the traces and decisions screens', () => {
  live(
    'lists stored traces, shows the picked span tree, and lists the guard verdicts the ring kept',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [storeFixture(calls), guardFixture],
        })
        yield* Effect.addFinalizer(() => connection.close)

        // One refused call is one decision, recorded by the guard the kernel really ran.
        yield* Effect.ignore(connection.invoke(publish, {}))

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')

        // `/traces` lists what the store kept: the failing run first, with its spans, its duration and its thread.
        yield* term.type('/traces')
        yield* term.press('return')
        const listed = yield* frameMatching(
          frames,
          seen => inScreen('traces')(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length === 2,
          'the stored traces',
        )
        assert.include(listed.text, 'Traces · 2')
        assert.include(listed.text, '✗ op agent.turn', 'a trace with a failed span is marked')
        assert.include(listed.text, '3 spans · 1.2s · run run-1', 'a trace from a run names the run it drove')
        assert.include(listed.text, '· op threads.list')
        assert.include(listed.text, '1 span · 3.2ms · no thread', 'a plain read is a row too')
        assert.include(listed.text, '[s] Spans  [/] filter  [esc] close')
        assert.notInclude(listed.text, 'secret', 'a row never carries a span payload')
        assert.deepStrictEqual(yield* Ref.get(calls), [{ operation: 'traces.list', input: { limit: 50 } }])
        yield* snapshot('traces', listed)

        // `s` reads the picked trace and shows its span tree, indented by depth, with each span's own duration.
        yield* term.type('s')
        yield* callsUntil(calls, 2, 'traces.get')
        const tree = yield* frameMatching(frames, seen => shows(seen, 'op usage.record'), 'the span tree')
        assert.include(tree.text, 'op agent.turn · 3 spans · 1.2s · 1 error')
        assert.include(tree.text, 'op agent.turn  1.2s')
        assert.include(tree.text, '  op models.call  900ms', 'a child span is indented one level')
        assert.include(tree.text, '    op usage.record  0.4ms ✗', 'a grandchild two, and a failed span is marked')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'traces.get', input: { traceId: 'tr-2' } })
        yield* snapshot('traces-tree', tree)

        // Esc goes back to the list, and one more closes it: the screens share nothing but the kernel.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen('traces')(seen) && settled(seen), 'the trace list again')
        yield* term.press('escape')

        // `/decisions` lists the verdict the ring kept, with the contribution that gave it and why.
        yield* term.type('/decisions')
        yield* term.press('return')
        const decisions = yield* frameMatching(
          frames,
          seen => inScreen('decisions')(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length >= 1,
          'the recent decisions',
        )
        assert.include(decisions.text, '✗ fixture.publish')
        assert.include(decisions.text, 'guard-fixture/no-agent-publish · a person publishes', 'the row names the contribution that refused and why')
        assert.include(decisions.text, 'deny', 'the section names the verdict')
        yield* snapshot('traces-decisions', decisions)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )
})
