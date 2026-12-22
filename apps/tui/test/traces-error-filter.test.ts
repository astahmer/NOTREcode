import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type TraceDetail, type TraceSummary, tracesGet, tracesList } from '@notrecode/tracing/contracts'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { Paint } from '../src/render/paint.ts'
import { view } from '../src/app/view.ts'
import { darkTheme } from '../src/app/theme.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * The Traces screen's `/` filter: the one term `errors` narrows the store to the traces with a failed span, so a broken
 * turn older than the fifty rows the screen loads still shows, and `s` still opens that trace's span tree. A term the
 * screen does not know names the one that works instead of listing every trace as if it matched. The frames here are the
 * filter's rendering proof; the calls are what proves the narrowing happened in the store, before the limit.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** Fifty clean reads and one failing turn older than all of them: the failing one sorts last, past the screen's limit. */
const cleanRead = (index: number): TraceSummary => ({
  traceId: `tr-${index}`,
  name: 'op threads.list',
  operationId: 'threads.list',
  startedAt: 1_700_000_000_000 + (index + 1) * 1_000,
  durationMs: 3.2,
  spans: 1,
  errors: 0,
  correlationId: `c-${index}`,
  thread: null,
  runId: null,
  planIdentity: null,
})

const failedTurn: TraceSummary = {
  traceId: 'tr-failed',
  name: 'op agent.turn',
  operationId: 'agent.turn',
  startedAt: 1_700_000_000_000,
  durationMs: 1_240.5,
  spans: 3,
  errors: 1,
  correlationId: 'c-failed',
  thread: 'th-1',
  runId: 'run-1',
  planIdentity: null,
}

const traces: ReadonlyArray<TraceSummary> = [failedTurn, ...Array.from({ length: 50 }, (_, index) => cleanRead(index))]

/** The failing trace as `traces.get` answers it: the turn, the model call under it and the read that failed. */
const detail = (traceId: string): TraceDetail => ({
  ...(traces.find(trace => trace.traceId === traceId) ?? failedTurn),
  tree: [
    {
      spanId: 's1',
      parentSpanId: null,
      name: 'op agent.turn',
      status: 'ok',
      startedAt: 1_700_000_000_000,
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
      startedAt: 1_700_000_000_012,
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
      startedAt: 1_700_000_000_950,
      offsetMs: 950,
      durationMs: 0.4,
      depth: 2,
      indent: '    ',
      attributes: {},
    },
  ],
})

/** What the screen asks the store, as the store reads it. */
const ListInput = Schema.Struct({
  limit: Schema.optionalKey(Schema.Number),
  errors: Schema.optionalKey(Schema.Boolean),
  operation: Schema.optionalKey(Schema.String),
})

/**
 * The store's own order: narrow by the term, then keep the newest `limit` rows. The failing turn is the oldest of 51, so
 * only a store that narrows before it limits returns it at all.
 */
const listed = (store: ReadonlyArray<TraceSummary>, input: Schema.Json): ReadonlyArray<TraceSummary> => {
  const { limit = 50, errors = false, operation } = Schema.decodeUnknownSync(ListInput)(input)
  return [...store]
    .sort((left, right) => right.startedAt - left.startedAt)
    .filter(trace => !errors || trace.errors > 0)
    .filter(trace => operation === undefined || trace.operationId === operation)
    .slice(0, limit)
}

/** The real contracts, answered from the samples above, recording what the TUI really sent. */
const storeFixture = (calls: Ref.Ref<ReadonlyArray<Call>>, store: ReadonlyArray<TraceSummary> = traces) => {
  const record = (operation: string, input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'traces-fixture',
    version: '0.1.0',
    operations: [tracesList, tracesGet],
    setup: Effect.succeed([
      contribute(tracesList).impl({
        name: 'traces-fixture',
        run: input => Effect.andThen(record('traces.list', input), Effect.succeed({ traces: listed(store, input) })),
      }),
      contribute(tracesGet).impl({
        name: 'traces-fixture',
        run: input => Effect.andThen(record('traces.get', input), Effect.succeed(detail(input.traceId))),
      }),
    ]),
  })
}

const artifacts = process.env['NOTRECODE_SCREENSHOTS'] === '1'

/** The frames, under the order's own directory: `apps/tui/artifacts/e2-traces-filter/`. */
const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (!artifacts) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'e2-traces-filter')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}-${seen.model.width}x${seen.model.height}.txt`), `${seen.text}\n`)
    const colored = Paint.frame({ previous: undefined, next: view(seen.model, darkTheme).screen, depth: 'truecolor', cursor: null })
    yield* fs.writeFileString(path.join(directory, `${name}-${seen.model.width}x${seen.model.height}.ansi`), `${colored}\n`)
  })

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'traces' && settled(seen)
const screenRows = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.length : -1)
const filtering = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.filtering
const queryOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.query.text : '')

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the traces screen’s error filter', () => {
  live(
    'narrows to the failed trace before the limit, names the one term it knows, and still opens that trace’s spans',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [storeFixture(calls)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')

        // `/traces` loads the newest fifty: every one of them a clean read, since the failed turn is older than all of them.
        yield* term.type('/traces')
        yield* term.press('return')
        const listedAll = yield* frameMatching(frames, seen => inScreen(seen) && screenRows(seen) === 50, 'the newest fifty traces')
        assert.include(listedAll.text, 'Traces · 50')
        assert.notInclude(listedAll.text, '✗ op agent.turn', 'the failed turn is past the fifty the screen loaded')
        assert.include(listedAll.text, '/ filter', 'the filter line says which key starts one')
        yield* record('unfiltered', listedAll)

        // A term the screen does not know names the one that works, and no trace stands in for a match it did not make.
        yield* term.type('/')
        const typing = yield* frameMatching(frames, filtering, 'the filter line open')
        assert.include(typing.text, 'type to narrow', 'the footer says what typing does')
        yield* term.type('erors')
        const unknownTerm = yield* frameMatching(
          frames,
          seen => inScreen(seen) && screenRows(seen) === 1 && seen.text.includes('nothing matched'),
          'the unknown term’s own row',
        )
        assert.include(unknownTerm.text, 'only `errors` narrows', 'an unsupported term names the usable one')
        assert.notInclude(unknownTerm.text, 'op threads.list', 'an unknown term never lists the unfiltered rows as a match')
        assert.notInclude(unknownTerm.text, '✗ op agent.turn', 'and never lists a trace it did not narrow to')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'traces.list', input: { limit: 50, operation: '' } })
        yield* record('unsupported', unknownTerm)

        // Esc clears the line: the load's own rows come back, unfiltered.
        yield* term.press('escape')
        const restored = yield* frameMatching(frames, seen => inScreen(seen) && !filtering(seen) && screenRows(seen) === 50, 'the unfiltered list again')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'traces.list', input: { limit: 50 } })
        yield* record('restored', restored)

        // `/errors` narrows in the store, before the limit: the one failed turn, older than the fifty, comes back.
        yield* term.type('/')
        yield* frameMatching(frames, filtering, 'the filter line open again')
        yield* term.type('errors')
        const narrowed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && screenRows(seen) === 1 && seen.text.includes('✗ op agent.turn'),
          'the failed traces only',
        )
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'traces.list', input: { limit: 50, errors: true } })
        assert.include(narrowed.text, 'Traces · 1')
        assert.include(narrowed.text, '3 spans · 1.2s · run run-1', 'the narrowed row is the same row, from the same read')
        assert.notInclude(narrowed.text, '· op threads.list', 'a clean read does not survive the errors filter')
        assert.strictEqual(queryOf(narrowed), 'errors')

        // The same narrowed list on a wide terminal, where the row has room for its whole detail.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120 && screenRows(seen) === 1, 'the narrowed list at 120x40')
        assert.include(wide.text, '✗ op agent.turn')
        yield* record('errors', wide)
        yield* record('errors', narrowed)

        // Enter keeps what the query narrowed and leaves the line, so the screen's own keys act on those rows again.
        yield* term.resize(80, 24)
        yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 80 && screenRows(seen) === 1, 'the narrowed list at 80x24')
        yield* term.press('return')
        const kept = yield* frameMatching(frames, seen => inScreen(seen) && !filtering(seen) && screenRows(seen) === 1, 'the kept rows')
        assert.include(kept.text, '✗ op agent.turn')

        // `s` reads the row the filter left: the same span tree the unfiltered list would have shown.
        yield* term.type('s')
        yield* callsUntil(calls, 2, 'traces.get')
        const tree = yield* frameMatching(frames, seen => seen.model.overlay._tag === 'OpResult' && seen.text.includes('op usage.record'), 'the span tree')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'traces.get', input: { traceId: 'tr-failed' } })
        assert.include(tree.text, 'op agent.turn · 3 spans · 1.2s · 1 error')
        assert.include(tree.text, '    op usage.record  0.4ms ✗', 'the failed span is marked, indented by its depth')
        yield* record('spans', tree)

        yield* term.press('escape', 'escape', 'escape')
        yield* term.press('ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )

  // A store whose fifty traces all finished ok: `/errors` narrowed every one of them away, and the row says exactly that.
  // Reading an empty narrowing as a typo sent a person hunting for the spelling of the word they had typed right.
  live(
    'a store with no failure says so on `/errors`, and only an unfinished term names the one that works',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const healthy: ReadonlyArray<TraceSummary> = Array.from({ length: 50 }, (_, index) => cleanRead(index))
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [storeFixture(calls, healthy)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')

        yield* term.type('/traces')
        yield* term.press('return')
        const listedAll = yield* frameMatching(frames, seen => inScreen(seen) && screenRows(seen) === 50, 'the fifty stored reads')
        assert.notInclude(listedAll.text, '✗', 'every stored trace finished ok')

        // A term still being typed narrows nothing the screen knows, and the row names the term that does.
        yield* term.type('/')
        yield* frameMatching(frames, filtering, 'the filter line open')
        yield* term.type('err')
        const partial = yield* frameMatching(
          frames,
          seen => inScreen(seen) && screenRows(seen) === 1 && seen.text.includes('only `errors` narrows'),
          'the unfinished term’s row',
        )
        assert.include(partial.text, 'nothing matched:', 'an unfinished term is not a narrowing yet')
        yield* record('partial', partial)

        // The term the screen knows, on a store with nothing to narrow to: the empty answer is the fact, not a miss.
        yield* term.type('ors')
        const noFailure = yield* frameMatching(
          frames,
          seen => inScreen(seen) && screenRows(seen) === 1 && seen.text.includes('no failed trace'),
          'the healthy store’s answer',
        )
        assert.include(noFailure.text, 'no failed trace in the store', 'an empty narrowing says the store kept no failure')
        assert.include(noFailure.text, 'esc shows all', 'and the row keeps the way back to every trace, uncut by the width')
        assert.notInclude(noFailure.text, 'only `errors` narrows', 'the term the screen knows is never read as a typo')
        assert.notInclude(noFailure.text, 'nothing matched:', 'and never as a miss')
        assert.notInclude(noFailure.text, 'op threads.list', 'the clean traces do not stand in for the ones narrowed away')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'traces.list', input: { limit: 50, errors: true } })
        yield* record('no-failure', noFailure)

        // Esc clears the line, and the load's own rows come back.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && !filtering(seen) && screenRows(seen) === 50, 'the unfiltered list again')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )
})
