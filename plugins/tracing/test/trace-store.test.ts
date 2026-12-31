import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Layer, Path, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { analyticsOperations } from '../src/analytics.ts'
import { tracesGet, tracesList } from '../src/traces-contracts.ts'
import type { TraceStoreOptions } from '../src/trace-store.ts'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'
import { asBuilder, chatInvoke, chatPlugin } from './fixtures.ts'

/** Spans are written by a background fiber; closing the kernel writes what is queued, so a fresh kernel reads it all. */
const traced = <E>(store: TraceStoreOptions, calls: (kernel: KernelShape) => Effect.Effect<unknown, E>) =>
  Effect.scoped(Effect.flatMap(makeKernel([makeTracingPlugin({ store }), usagePlugin, chatPlugin]), calls))

const reader = (store: TraceStoreOptions = {}) => makeKernel([makeTracingPlugin({ store })])

const services = () => Layer.mergeAll(memoryUsageStore, SqliteClient.layer({ filename: ':memory:' }))

describe('local trace store', () => {
  it.effect('keeps each call as a trace whose span tree nests the calls it made, with identities and no payloads', () =>
    Effect.gen(function* () {
      yield* traced({}, kernel => kernel.invoke(chatInvoke, { prompt: 'secret prompt text', costMicros: 5 }).pipe(asBuilder, Effect.asVoid))
      const kernel = yield* reader()
      const { traces } = yield* kernel.invoke(tracesList, {})
      assert.strictEqual(traces.length, 1)
      const [summary] = traces
      assert.include(summary, {
        name: 'op chat.invoke',
        operationId: 'chat.invoke',
        spans: 2,
        errors: 0,
        correlationId: 'turn-42',
        thread: 'th-1',
        runId: null,
      })
      const detail = yield* kernel.invoke(tracesGet, { traceId: summary?.traceId ?? '' })
      assert.deepStrictEqual(
        detail.tree.map(span => `${span.indent}${span.name} (${span.status})`),
        ['op chat.invoke (ok)', '  op usage.record (ok)'],
      )
      assert.deepStrictEqual(detail.tree[0]?.attributes, {
        'operation.id': 'chat.invoke',
        'participant.id': 'agent:builder',
        'participant.kind': 'agent',
        'correlation.id': 'turn-42',
        'scope.thread': 'th-1',
        'scope.project': 'notrecode',
        'output.bytes': '31',
      })
      assert.notInclude(JSON.stringify(detail), 'secret prompt text')
    }).pipe(Effect.provide(services())),
  )

  it.effect('names the process that recorded each trace, and none for a span an earlier build stored', () =>
    Effect.gen(function* () {
      const host = yield* Host
      const recordedBy = (pid: number) =>
        traced({}, kernel => Effect.asVoid(kernel.invoke(chatInvoke, { prompt: 'hi', costMicros: 1 }))).pipe(Effect.provideService(Host, { ...host, pid }))
      yield* recordedBy(101)
      yield* recordedBy(202)
      const sql = yield* SqlClient.SqlClient
      yield* sql`INSERT INTO trace_spans (span_id, trace_id, name, status, start_us, end_us, attributes) VALUES ('s-old', 't-old', 'op old', 'ok', 0, 1, '{}')`
      const kernel = yield* reader()
      const { traces } = yield* kernel.invoke(tracesList, {})
      assert.sameMembers(
        traces.map(trace => `${trace.name} ${trace.pid}`),
        ['op chat.invoke 101', 'op chat.invoke 202', 'op old null'],
      )
      const second = traces.find(trace => trace.pid === 202)
      assert.strictEqual((yield* kernel.invoke(tracesGet, { traceId: second?.traceId ?? '' })).pid, 202)
    }).pipe(Effect.provide(services())),
  )

  it.effect('filters by errors and operation', () =>
    Effect.gen(function* () {
      yield* traced({}, kernel =>
        Effect.andThen(kernel.invoke(chatInvoke, { prompt: 'ok', costMicros: 1 }), Effect.ignore(kernel.invoke(chatInvoke, { prompt: 'fail', costMicros: 0 }))),
      )
      const kernel = yield* reader()
      const failed = yield* kernel.invoke(tracesList, { errors: true })
      assert.deepStrictEqual(
        failed.traces.map(trace => [trace.name, trace.errors]),
        [['op chat.invoke', 1]],
      )
      const records = yield* kernel.invoke(tracesList, { operation: 'usage.record' })
      assert.strictEqual(records.traces.length, 1)
      const missing = yield* Effect.flip(kernel.invoke(tracesGet, { traceId: 'nope' }))
      assert.strictEqual(missing._tag, 'TraceNotFound')
    }).pipe(Effect.provide(services())),
  )

  it.effect('hourly totals keep the error each failed call ended with after its spans are gone', () =>
    Effect.gen(function* () {
      yield* traced({ maxSpans: 1 }, kernel =>
        Effect.andThen(
          kernel.invoke(chatInvoke, { prompt: 'ok', costMicros: 1 }),
          Effect.forEach(['fail', 'fail'], prompt => Effect.ignore(kernel.invoke(chatInvoke, { prompt, costMicros: 0 }))),
        ),
      )
      const sql = yield* SqlClient.SqlClient
      const rows = yield* sql`SELECT error_tag AS "errorTag", SUM(calls) AS calls, SUM(failures) AS failures FROM trace_hourly
        WHERE operation_id = 'chat.invoke' GROUP BY error_tag ORDER BY error_tag`
      assert.deepStrictEqual(rows, [
        { errorTag: '', calls: 1, failures: 0 },
        { errorTag: 'ChatFailed', calls: 2, failures: 2 },
      ])
    }).pipe(Effect.provide(services())),
  )

  it.effect('retention keeps at most maxSpans spans, the newest', () =>
    Effect.gen(function* () {
      yield* traced({ maxSpans: 3 }, kernel =>
        Effect.forEach(
          [1, 2, 3],
          index => Effect.andThen(TestClock.adjust('1 second'), kernel.invoke(chatInvoke, { prompt: `p${index}`, costMicros: index })),
          {
            discard: true,
          },
        ),
      )
      const kernel = yield* reader()
      const { traces } = yield* kernel.invoke(tracesList, {})
      assert.deepStrictEqual(
        traces.map(trace => [trace.startedAt, trace.spans]),
        [
          [3_000, 2],
          [2_000, 1],
        ],
      )
    }).pipe(Effect.provide(services())),
  )

  const storedSpans = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [row] = yield* sql<{ readonly spans: number }>`SELECT COUNT(*) AS spans FROM trace_spans`

    return row?.spans ?? 0
  })

  const ask = (kernel: KernelShape) => kernel.invoke(chatInvoke, { prompt: 'p', costMicros: 1 })

  it.effect('spans that end within the write interval share one commit', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeTracingPlugin({ store: { writeIntervalMillis: 1_000 } }), usagePlugin, chatPlugin])
        yield* ask(kernel)
        yield* TestClock.adjust('900 millis')
        yield* ask(kernel)
        assert.strictEqual(yield* storedSpans, 0)
        yield* TestClock.adjust('100 millis')
        assert.strictEqual(yield* storedSpans, 4)
      }),
    ).pipe(Effect.provide(services())),
  )

  const storedTotals = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [row] = yield* sql<{ readonly rows: number; readonly calls: number | null }>`SELECT COUNT(*) AS rows, SUM(calls) AS calls FROM trace_hourly`
    const [durations] = yield* sql<{ readonly rows: number }>`SELECT COUNT(*) AS rows FROM trace_durations`

    return { rows: row?.rows ?? 0, calls: row?.calls ?? 0, durations: durations?.rows ?? 0 }
  })

  it.effect('the hourly totals of several batches wait in memory and are saved once per totals interval', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeTracingPlugin({ store: { writeIntervalMillis: 1_000, totalsIntervalMillis: 60_000 } }), usagePlugin, chatPlugin])
        yield* ask(kernel)
        yield* TestClock.adjust('1 second')
        yield* ask(kernel)
        yield* TestClock.adjust('1 second')
        assert.strictEqual(yield* storedSpans, 4)
        assert.deepStrictEqual(yield* storedTotals, { rows: 0, calls: 0, durations: 0 })
        yield* ask(kernel)
        yield* TestClock.adjust('58 seconds')
        assert.deepStrictEqual(yield* storedTotals, { rows: 2, calls: 6, durations: 2 })
      }),
    ).pipe(Effect.provide(services())),
  )

  it.effect('a usage read and the close save the totals still waiting in memory', () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([makeTracingPlugin({ store: { totalsIntervalMillis: 60_000 } }), usagePlugin, chatPlugin])
          yield* ask(kernel)
          yield* TestClock.adjust('1 second')
          assert.deepStrictEqual(yield* storedTotals, { rows: 0, calls: 0, durations: 0 })
          const { operations } = yield* kernel.invoke(analyticsOperations, {})
          assert.strictEqual(operations.find(row => row.operationId === 'chat.invoke')?.calls, 1)
          assert.deepStrictEqual(yield* storedTotals, { rows: 2, calls: 2, durations: 2 })
          yield* ask(kernel)
        }),
      )
      assert.deepStrictEqual(yield* storedTotals, { rows: 2, calls: 4, durations: 2 })
    }).pipe(Effect.provide(services())),
  )

  it.effect('a read answers with the spans still waiting for their write', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeTracingPlugin({ store: {} }), usagePlugin, chatPlugin])
        yield* ask(kernel)
        const { traces } = yield* kernel.invoke(tracesList, {})
        assert.deepStrictEqual(
          traces.map(trace => [trace.name, trace.spans]),
          [['op chat.invoke', 2]],
        )
      }),
    ).pipe(Effect.provide(services())),
  )

  it.effect('a failed call is written at once, so the span that explains a crash is kept', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeTracingPlugin({ store: { writeIntervalMillis: 60_000 } }), usagePlugin, chatPlugin])
        yield* ask(kernel)
        yield* TestClock.adjust(0)
        assert.strictEqual(yield* storedSpans, 0)
        yield* Effect.ignore(kernel.invoke(chatInvoke, { prompt: 'fail', costMicros: 0 }))
        yield* TestClock.adjust(0)
        assert.strictEqual(yield* storedSpans, 3)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.effect('a burst that half fills the queue is written before the interval ends, so no span is dropped', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeTracingPlugin({ store: { maxQueue: 16, writeIntervalMillis: 60_000 } }), usagePlugin, chatPlugin])
        yield* Effect.forEach(Array.from({ length: 20 }), () => Effect.andThen(ask(kernel), TestClock.adjust(0)), { discard: true })
        const { traces } = yield* kernel.invoke(tracesList, { limit: 100 })
        assert.strictEqual(traces.length, 20)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.effect('repairs an hourly totals table left on the old key so its upsert writes again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-traces-' }), 'traces.sqlite')
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE _migrations (plugin TEXT NOT NULL, id TEXT NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (plugin, id))`
        for (const id of ['001_trace_spans', '002_trace_hourly', '003_trace_durations', '004_trace_hourly_error_tag'])
          yield* sql`INSERT INTO _migrations (plugin, id, applied_at) VALUES ('observability-traces', ${id}, 1)`
        yield* sql`CREATE TABLE trace_spans (
          id INTEGER PRIMARY KEY,
          span_id TEXT NOT NULL UNIQUE,
          trace_id TEXT NOT NULL,
          parent_span_id TEXT,
          name TEXT NOT NULL,
          status TEXT NOT NULL,
          start_us INTEGER NOT NULL,
          end_us INTEGER NOT NULL,
          attributes TEXT NOT NULL,
          operation_id TEXT,
          correlation_id TEXT,
          thread TEXT,
          run_id TEXT,
          plan_identity TEXT
        )`
        yield* sql`CREATE TABLE trace_hourly (
          hour INTEGER NOT NULL,
          operation_id TEXT NOT NULL,
          caller TEXT NOT NULL,
          subject TEXT NOT NULL,
          calls INTEGER NOT NULL,
          failures INTEGER NOT NULL,
          last_us INTEGER NOT NULL,
          PRIMARY KEY (hour, operation_id, caller, subject)
        ) WITHOUT ROWID`
        yield* sql`INSERT INTO trace_hourly (hour, operation_id, caller, subject, calls, failures, last_us)
          VALUES (1, 'chat.invoke', 'agent', '', 2, 0, 1)`
        yield* sql`CREATE TABLE trace_durations (
          hour INTEGER NOT NULL,
          operation_id TEXT NOT NULL,
          buckets TEXT NOT NULL,
          PRIMARY KEY (hour, operation_id)
        ) WITHOUT ROWID`
        yield* traced({}, kernel => Effect.asVoid(kernel.invoke(chatInvoke, { prompt: 'after repair', costMicros: 1 })))
        const spans = yield* sql<{ readonly spans: number }>`SELECT COUNT(*) AS spans FROM trace_spans`
        assert.strictEqual(spans[0]?.spans, 2)
        const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('trace_hourly') WHERE pk > 0 ORDER BY pk`
        assert.deepStrictEqual(
          columns.map(column => column.name),
          ['hour', 'operation_id', 'caller', 'subject', 'error_tag'],
        )
        const migrated = yield* sql<{
          readonly calls: number
          readonly errorTag: string
        }>`SELECT calls, error_tag AS "errorTag" FROM trace_hourly WHERE hour = 1`
        assert.deepStrictEqual(migrated, [{ calls: 2, errorTag: '' }])
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(memoryUsageStore, SqliteClient.layer({ filename }))))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  const askTimes = (kernel: KernelShape, times: number) => Effect.forEach(Array.from({ length: times }), () => ask(kernel), { discard: true })

  it.effect('by default keeps every span of the last hour, and the newest 5000 of a quiet server whatever their age', () =>
    Effect.gen(function* () {
      yield* traced({}, kernel => askTimes(kernel, 2_600))
      assert.strictEqual(yield* storedSpans, 5_200)
      yield* TestClock.adjust('2 hours')
      yield* traced({}, ask)
      assert.strictEqual(yield* storedSpans, 5_000)
    }).pipe(Effect.provide(services())),
  )

  it.effect('a store far over its limit shrinks by at most 2000 spans a write, never in one long delete', () =>
    Effect.gen(function* () {
      yield* traced({}, kernel => askTimes(kernel, 2_600))
      const counts: Array<number> = []
      for (const _ of [1, 2, 3]) {
        yield* traced({ maxSpans: 100 }, ask)
        counts.push(yield* storedSpans)
      }
      assert.deepStrictEqual(counts, [3_202, 1_204, 100])
    }).pipe(Effect.provide(services())),
  )

  it.effect('a batch written to a full store touches the pages it adds and frees, not one per span in an index', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-traces-' }), 'traces.sqlite')
      const calls = (count: number) => traced({ maxSpans: 5_000 }, kernel => askTimes(kernel, count))
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* calls(2_500)
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`
        yield* calls(50)
        const [wal] = yield* sql<{ readonly log: number }>`PRAGMA wal_checkpoint(PASSIVE)`
        assert.isAbove(wal?.log ?? 0, 0, 'the batch is in the log')
        assert.isBelow(wal?.log ?? 0, 60, 'pages 100 spans wrote')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(memoryUsageStore, SqliteClient.layer({ filename }))))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('retention drops spans older than maxAgeMillis', () =>
    Effect.gen(function* () {
      const store = { maxAgeMillis: 3_600_000, minSpans: 0 }
      yield* traced(store, kernel =>
        Effect.gen(function* () {
          yield* kernel.invoke(chatInvoke, { prompt: 'old', costMicros: 1 })
          yield* TestClock.adjust('2 hours')
        }),
      )
      yield* traced(store, kernel => Effect.asVoid(kernel.invoke(chatInvoke, { prompt: 'new', costMicros: 1 })))
      const kernel = yield* reader(store)
      // Only the calls of this test: the usage plugin's hourly look at the cache hit leaves traces of its own meanwhile.
      const { traces } = yield* kernel.invoke(tracesList, { operation: 'chat.invoke' })
      assert.deepStrictEqual(
        traces.map(trace => trace.startedAt),
        [7_200_000],
      )
    }).pipe(Effect.provide(services())),
  )

  it.effect('does not trace the reads that serve the trace store: watching traces never adds the watcher', () =>
    Effect.gen(function* () {
      yield* traced({}, kernel => Effect.andThen(kernel.invoke(chatInvoke, { prompt: 'watched', costMicros: 1 }), kernel.invoke(tracesList, {})))
      const kernel = yield* reader()
      const { traces } = yield* kernel.invoke(tracesList, {})
      assert.deepStrictEqual(
        traces.map(trace => trace.name),
        ['op chat.invoke'],
      )
    }).pipe(Effect.provide(services())),
  )

  it.effect('calls under a foreign long-lived span (a server connection) are separate traces; a propagated external parent is kept', () =>
    Effect.gen(function* () {
      yield* traced({}, kernel =>
        Effect.gen(function* () {
          // Two calls over one "connection": the default tracer's span, never stored, must not join them into one trace.
          yield* Effect.withSpan(
            Effect.andThen(kernel.invoke(chatInvoke, { prompt: 'a', costMicros: 1 }), kernel.invoke(chatInvoke, { prompt: 'b', costMicros: 1 })),
            'connection',
          )
          const external = Tracer.externalSpan({ traceId: 'f'.repeat(32), spanId: 'e'.repeat(16) })
          yield* kernel.invoke(chatInvoke, { prompt: 'c', costMicros: 1 }).pipe(Effect.withParentSpan(external))
        }),
      )
      const kernel = yield* reader()
      const { traces } = yield* kernel.invoke(tracesList, { operation: 'chat.invoke' })
      assert.strictEqual(traces.length, 3)
      assert.isTrue(traces.some(trace => trace.traceId === 'f'.repeat(32)))
    }).pipe(Effect.provide(services())),
  )
})
