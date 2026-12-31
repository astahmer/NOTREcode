import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { OffThreadReadFailed, OffThreadReads } from '@notrecode/storage/off-thread-reads'
import { Clock, Context, Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { analyticsOperations } from '../src/analytics.ts'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { exportingTracer, type FinishedSpan } from '../src/tracer-exporter.ts'
import { makeTraceStore } from '../src/trace-store.ts'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'
import { tracingPlugin } from '../src/tracing.ts'
import { asBuilder, chatInvoke, chatPlugin, recordingTracer } from './fixtures.ts'

/**
 * `analytics.operations` reads the stored traces, so the proof is the numbers it reads back: ten calls of one operation
 * with known durations and two failures must answer the exact nearest-rank p50/p95 and a 0.2 failure rate, and a
 * caller's plugin, limit and window must narrow the same rows. The spans arrive the way another process's do, through
 * the store's own exporter, and the owning plugin is resolved by the live generation (the `chat` fixture implements
 * `chat.invoke`), never by a table in the query.
 */

const services = () => Layer.mergeAll(memoryUsageStore, SqliteClient.layer({ filename: ':memory:' }))

const hour = 3_600_000

let sequence = 0

/** One span as the store receives it: an operation call that took `durationMs`, started at an epoch millisecond. */
const spanOf = (options: {
  readonly operation: string
  readonly startedAt: number
  readonly durationMs: number
  readonly failed?: boolean
  readonly bytes?: number
}): FinishedSpan => {
  sequence++
  const id = sequence.toString(16).padStart(16, '0')
  return {
    name: `op ${options.operation}`,
    traceId: 'a'.repeat(32),
    spanId: id,
    parentSpanId: undefined,
    startTimeNanos: BigInt(options.startedAt) * 1_000_000n,
    endTimeNanos: BigInt(options.startedAt + options.durationMs) * 1_000_000n,
    attributes: new Map<string, unknown>([
      ['operation.id', options.operation],
      ...(options.bytes === undefined ? [] : [['output.bytes', options.bytes] as const]),
    ]),
    status: options.failed === true ? 'error' : 'ok',
  }
}

/** Spans written through the store's exporter, flushed when its scope closes: the same path a traced process uses. */
const seeded = (spans: ReadonlyArray<FinishedSpan>, options: { readonly maxSpans?: number; readonly maxAgeMillis?: number; readonly minSpans?: number } = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* makeTraceStore(options)
      for (const span of spans) store.exporter.export(span)
    }),
  )

const reader = () => makeKernel([makeTracingPlugin({ store: {} }), usagePlugin, chatPlugin])

describe('analytics.operations', () => {
  it.effect('reads through the reader beside the server, with the same answer, and a stopped reader is a clear error', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const filename = `${yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-analytics-' })}/traces.sqlite`
      yield* Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        yield* seeded([
          spanOf({ operation: 'chat.invoke', startedAt: now - 60_000, durationMs: 7 }),
          spanOf({ operation: 'usage.record', startedAt: now - 50_000, durationMs: 2, failed: true }),
        ])
        const kernel = yield* reader()
        const onTheServer = yield* kernel.invoke(analyticsOperations, {})
        assert.lengthOf(onTheServer.operations, 2)

        const sql = yield* SqlClient.SqlClient
        const beside = Context.get(yield* Layer.build(SqliteClient.layer({ filename, readonly: true })), SqlClient.SqlClient)
        const read: Array<string> = []
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* OffThreadReads.offer(sql, {
              read: (text, params) => {
                read.push(text)
                return beside.unsafe<object>(text, params).pipe(Effect.mapError(error => new OffThreadReadFailed({ message: error.message, hint: '' })))
              },
            })
            assert.deepStrictEqual(yield* kernel.invoke(analyticsOperations, {}), onTheServer)
          }),
        )
        // The totals, the slowest calls, what was seen, the two oldest hours, then the durations, callers and errors.
        assert.lengthOf(read, 8)

        yield* OffThreadReads.offer(sql, { read: () => Effect.fail(new OffThreadReadFailed({ message: 'the reader stopped', hint: 'Try again.' })) })
        const error = yield* Effect.flip(kernel.invoke(analyticsOperations, {}))
        assert.include(error, { _tag: 'TraceStoreError', hint: 'Try again.' })
      }).pipe(Effect.provide(Layer.mergeAll(memoryUsageStore, SqliteClient.layer({ filename }))))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reports calls, failures, failure rate and the nearest-rank p50/p95 per operation, and no payload', () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* seeded([
        // Ten calls of one operation, one millisecond apart in length, two of them failed.
        ...Array.from({ length: 10 }, (_, index) =>
          spanOf({
            operation: 'chat.invoke',
            startedAt: now - 60_000 + (index + 1) * 1_000,
            durationMs: index + 1,
            failed: index === 4 || index === 9,
            bytes: (index + 1) * 100,
          }),
        ),
        ...Array.from({ length: 4 }, (_, index) => spanOf({ operation: 'usage.record', startedAt: now - 40_000 + (index + 1) * 1_000, durationMs: 2 })),
        // An operation no loaded plugin declares any more, and a span that names none: kept and skipped respectively.
        spanOf({ operation: 'gone.operation', startedAt: now - 30_000, durationMs: 3 }),
        { ...spanOf({ operation: 'ignored', startedAt: now - 20_000, durationMs: 1 }), attributes: new Map([['prompt', 'secret prompt text']]) },
      ])
      const kernel = yield* reader()
      const { operations } = yield* kernel.invoke(analyticsOperations, {})
      assert.deepStrictEqual(operations, [
        {
          operationId: 'chat.invoke',
          plugin: 'chat',
          calls: 10,
          failures: 2,
          failureRate: 0.2,
          callers: { unknown: 10 },
          channels: { background: 10 },
          topCallers: [{ caller: 'unknown', via: null, calls: 10, failures: 2, totalMs: 55 }],
          errors: { unknown: 2 },
          totalMs: 55,
          maxMs: 10,
          p50Ms: 5,
          p95Ms: 10,
          bytesOut: 5_500,
          p50Bytes: 500,
          p95Bytes: 1_000,
          openEnded: false,
        },
        // Spans written before sizes were measured: unknown, not zero.
        {
          operationId: 'usage.record',
          plugin: 'usage',
          calls: 4,
          failures: 0,
          failureRate: 0,
          callers: { unknown: 4 },
          channels: { background: 4 },
          topCallers: [{ caller: 'unknown', via: null, calls: 4, failures: 0, totalMs: 8 }],
          errors: {},
          totalMs: 8,
          maxMs: 2,
          p50Ms: 2,
          p95Ms: 2,
          bytesOut: null,
          p50Bytes: null,
          p95Bytes: null,
          openEnded: false,
        },
        {
          operationId: 'gone.operation',
          plugin: null,
          calls: 1,
          failures: 0,
          failureRate: 0,
          callers: { unknown: 1 },
          channels: { background: 1 },
          topCallers: [{ caller: 'unknown', via: null, calls: 1, failures: 0, totalMs: 3 }],
          errors: {},
          totalMs: 3,
          maxMs: 3,
          p50Ms: 3,
          p95Ms: 3,
          bytesOut: null,
          p50Bytes: null,
          p95Bytes: null,
          openEnded: false,
        },
      ])
      assert.notInclude(JSON.stringify(operations), 'secret prompt text')
    }).pipe(Effect.provide(services())),
  )

  it.effect('narrows to one plugin, keeps the busiest first up to the limit, and windows by since and until', () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* seeded([
        // The totals are hourly, so the chat calls sit three hours back and the cutoff two hours back.
        ...Array.from({ length: 10 }, (_, index) =>
          spanOf({ operation: 'chat.invoke', startedAt: now - 3 * hour + (index + 1) * 1_000, durationMs: index + 1 }),
        ),
        ...Array.from({ length: 4 }, (_, index) => spanOf({ operation: 'usage.record', startedAt: now - 40_000 + (index + 1) * 1_000, durationMs: 2 })),
        spanOf({ operation: 'gone.operation', startedAt: now - 30_000, durationMs: 3 }),
      ])
      const kernel = yield* reader()
      const byPlugin = yield* kernel.invoke(analyticsOperations, { plugin: 'usage' })
      assert.deepStrictEqual(
        byPlugin.operations.map(row => [row.operationId, row.calls]),
        [['usage.record', 4]],
      )
      const limited = yield* kernel.invoke(analyticsOperations, { limit: 2 })
      assert.deepStrictEqual(
        limited.operations.map(row => row.operationId),
        ['chat.invoke', 'usage.record'],
      )
      // Only the calls that started after the cutoff: the ten chat calls are older than it.
      const windowed = yield* kernel.invoke(analyticsOperations, { since: now - 2 * hour })
      assert.deepStrictEqual(
        windowed.operations.map(row => [row.operationId, row.calls]),
        [
          ['usage.record', 4],
          ['gone.operation', 1],
        ],
      )
      // `until` ends the window: only the chat calls started before the cutoff two hours back.
      const bounded = yield* kernel.invoke(analyticsOperations, { since: now - 4 * hour, until: now - 2 * hour })
      assert.deepStrictEqual(
        bounded.operations.map(row => [row.operationId, row.calls]),
        [['chat.invoke', 10]],
      )
    }).pipe(Effect.provide(services())),
  )

  it.effect('a traced call stores the UTF-8 size of its answer as JSON, and the report totals it', () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.flatMap(makeKernel([makeTracingPlugin({ store: {} }), usagePlugin, chatPlugin]), kernel =>
          kernel.invoke(chatInvoke, { prompt: 'héllo', costMicros: 1 }).pipe(asBuilder),
        ),
      )
      const kernel = yield* reader()
      const { operations } = yield* kernel.invoke(analyticsOperations, {})
      const chat = operations.find(row => row.operationId === 'chat.invoke')
      // `"answer to: héllo"`: 18 characters, 19 bytes, because é takes two.
      assert.deepStrictEqual([chat?.bytesOut, chat?.p50Bytes, chat?.p95Bytes], [19, 19, 19])
    }).pipe(Effect.provide(services())),
  )

  it.effect('counts calls per caller after their spans are gone, and names the declared operations nobody called', () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const called = (participant: string, startedAt: number) => {
        const span = spanOf({ operation: 'chat.invoke', startedAt, durationMs: 1 })
        return { ...span, attributes: new Map([...span.attributes, ['participant.kind', participant]]) }
      }
      // Three calls, two by an agent and one by a person, in a store that keeps a single span.
      yield* seeded([called('agent', now - 3 * hour), called('agent', now - 2 * hour), called('human', now - 1_000)], { maxSpans: 1 })
      const kernel = yield* reader()
      const answer = yield* kernel.invoke(analyticsOperations, { idle: true })
      const chat = answer.operations.find(row => row.operationId === 'chat.invoke')
      assert.deepStrictEqual([chat?.calls, chat?.callers], [3, { agent: 2, human: 1 }])
      assert.strictEqual(answer.countedSince, Math.floor((now - 3 * hour) / hour) * hour)
      // `usage.record` is declared by the loaded usage plugin and never ran: idle, named with its plugin.
      assert.deepInclude(answer.idle ?? [], { operationId: 'usage.record', plugin: 'usage' })
      assert.notDeepInclude(answer.idle ?? [], { operationId: 'chat.invoke', plugin: 'chat' })
      // Hundreds of operations are idle on a real installation: a plain call only counts them.
      const plain = yield* kernel.invoke(analyticsOperations, {})
      assert.deepStrictEqual([plain.idle, plain.idleCount], [undefined, answer.idle?.length])
      // A window after the agent's calls keeps only the person's.
      const recent = yield* kernel.invoke(analyticsOperations, { since: now - hour })
      assert.deepStrictEqual(recent.operations.find(row => row.operationId === 'chat.invoke')?.callers, { human: 1 })
    }).pipe(Effect.provide(services())),
  )

  // 2026-12-24: the store keeps the last hour of spans, so a day's report must not shrink to that hour.
  it.effect('a day is answered whole by a store that keeps an hour of spans, and only the sizes describe that hour', () =>
    Effect.gen(function* () {
      const now = 1_766_000_000_000
      yield* TestClock.setTime(now)
      // Twelve calls over twelve hours, the oldest the slowest; the last one alone is under an hour old.
      yield* seeded(
        Array.from({ length: 12 }, (_, index) =>
          spanOf({
            operation: 'chat.invoke',
            startedAt: now - (12 - index) * hour + 60_000,
            durationMs: 1_200 - index * 100,
            failed: index === 0,
            bytes: index + 1,
          }),
        ),
        { maxAgeMillis: hour, minSpans: 1 },
      )
      const kernel = yield* reader()
      const answer = yield* kernel.invoke(analyticsOperations, { last: '24h', operation: 'chat.invoke' })
      const chat = answer.operations[0]
      assert.deepStrictEqual([chat?.calls, chat?.failures, chat?.maxMs, chat?.totalMs], [12, 1, 1_200, 7_800])
      assert.deepStrictEqual(
        chat?.topCallers.map(caller => caller.calls),
        [12],
      )
      assert.isTrue((chat?.p95Ms ?? 0) >= 1_200, `p95 ${chat?.p95Ms}`)
      assert.deepStrictEqual([answer.slowest[0]?.durationMs, answer.slowest[0]?.startedAt], [1_200, now - 12 * hour + 60_000])
      assert.deepStrictEqual([chat?.bytesOut, chat?.p50Bytes, chat?.p95Bytes], [12, 12, 12])
    }).pipe(Effect.provide(services())),
  )

  // 2026-12-19: p50/p95 came from the last 5000 spans while calls covered the window the hourly totals hold, so the two
  // columns described different calls. Hourly duration summaries outlive the spans and answer the same window.
  it.effect('p50 and p95 cover the calls the totals count, after the spans that timed them are gone', () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      // Ten calls of 10 … 100 ms, one an hour, in a store that keeps two spans.
      yield* seeded(
        Array.from({ length: 10 }, (_, index) => spanOf({ operation: 'chat.invoke', startedAt: now - (10 - index) * hour, durationMs: (index + 1) * 10 })),
        { maxSpans: 2 },
      )
      const kernel = yield* reader()
      const chat = (yield* kernel.invoke(analyticsOperations, {})).operations.find(row => row.operationId === 'chat.invoke')
      assert.strictEqual(chat?.calls, 10)
      // A summary keeps a quarter-octave bucket per call: the rank's call, rounded up by less than a fifth.
      const p50 = chat?.p50Ms ?? 0
      const p95 = chat?.p95Ms ?? 0
      assert.isTrue(p50 >= 50 && p50 < 50 * 1.19, `p50 ${p50}`)
      assert.isTrue(p95 >= 100 && p95 < 100 * 1.19, `p95 ${p95}`)
    }).pipe(Effect.provide(services())),
  )

  // 2026-12-19: the Tools tab ranked threads.model, machine.where and workspaces.changes at a 5.2 s p95: every one was a
  // ui.contextCards child its 5 s card timeout interrupted, stored at full length as a success. And runs.drive, agent.events
  // and the other streams sat on top of the ranking by lasting as long as what they follow.
  it.effect('an interrupted call is counted but adds no duration, and an open-ended operation says so', () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const interrupted = spanOf({ operation: 'chat.invoke', startedAt: now - 10_000, durationMs: 5_000 })
      yield* seeded([
        ...[1, 2, 3].map(durationMs => spanOf({ operation: 'chat.invoke', startedAt: now - 20_000 + durationMs, durationMs })),
        { ...interrupted, attributes: new Map([...interrupted.attributes, ['exit.interrupted', true]]) },
        spanOf({ operation: 'chat.stream', startedAt: now - 30_000, durationMs: 25_000 }),
      ])
      const kernel = yield* reader()
      const { operations } = yield* kernel.invoke(analyticsOperations, {})
      assert.deepStrictEqual(
        operations.map(row => [row.operationId, row.calls, row.p95Ms, row.openEnded]),
        [
          ['chat.invoke', 4, 3, false],
          ['chat.stream', 1, 25_000, true],
        ],
      )
    }).pipe(Effect.provide(services())),
  )

  // 2026-12-23: the owner saw the lead query the database by hand for two answers: which timer asks for the runs list
  // 922 000 times a day, and why 80 % of the agent starts fail. The totals knew a caller only as `automation`, the error
  // names were stored but never answered, and the spans that would tell covered nine minutes.
  it.effect('names who calls an operation, from which work and why its calls failed, after the spans are gone', () =>
    Effect.gen(function* () {
      const now = 1_766_000_000_000
      yield* TestClock.setTime(now)
      const call = (options: {
        readonly operation: string
        readonly participant: string
        readonly via?: string
        readonly startedAt: number
        readonly durationMs: number
        readonly error?: string
        readonly thread?: string
      }): FinishedSpan => {
        const span = spanOf({ ...options, failed: options.error !== undefined })
        return {
          ...span,
          parentName: options.via,
          attributes: new Map<string, unknown>([
            ...span.attributes,
            ['participant.id', options.participant],
            ...(options.error === undefined ? [] : [['exit.error', options.error] as const]),
            ...(options.thread === undefined ? [] : [['scope.thread', options.thread] as const]),
          ]),
        }
      }
      yield* seeded(
        [
          ...Array.from({ length: 6 }, (_, index) =>
            call({
              operation: 'usage.record',
              participant: 'automation:stalled',
              via: 'delegation stalled sweep',
              startedAt: now - 9_000 + index,
              durationMs: 1,
            }),
          ),
          // One caller, though each call names another run: an id in a name never makes a row of its own.
          ...['0c8a4f6e-1111-4222-8333-444455556666', '1d9b5a7f-1111-4222-8333-444455556666'].map((id, index) =>
            call({ operation: 'usage.record', participant: 'agent:claude-code', via: `run ${id}`, startedAt: now - 8_000 + index, durationMs: 2 }),
          ),
          ...Array.from({ length: 5 }, (_, index) =>
            call({
              operation: 'chat.invoke',
              participant: 'local',
              startedAt: now - 7_000 + index,
              durationMs: index === 0 ? 900 : 10,
              ...(index === 0 ? { thread: 'slow-thread' } : { error: 'OperationDenied' }),
            }),
          ),
          // Two days old: outside the last 24 hours.
          call({ operation: 'gone.operation', participant: 'local', startedAt: now - 48 * hour, durationMs: 60_000 }),
        ],
        { maxSpans: 1 },
      )
      const kernel = yield* reader()
      // The report is traced too: its own calls are not the installation's under test.
      const others = <Row extends { readonly operationId: string }>(rows: ReadonlyArray<Row>) => rows.filter(row => !row.operationId.startsWith('analytics.'))
      const byCalls = yield* kernel.invoke(analyticsOperations, { last: '24h' })
      assert.deepStrictEqual(
        others(byCalls.operations).map(row => [row.operationId, row.calls]),
        [
          ['usage.record', 8],
          ['chat.invoke', 5],
        ],
      )
      assert.deepStrictEqual(others(byCalls.operations)[0]?.topCallers, [
        { caller: 'automation:stalled', via: 'delegation stalled sweep', calls: 6, failures: 0, totalMs: 6 },
        { caller: 'agent:claude-code', via: 'run *', calls: 2, failures: 0, totalMs: 4 },
      ])

      const byFailures = yield* kernel.invoke(analyticsOperations, { last: '24h', sort: 'failures', limit: 1 })
      assert.deepStrictEqual(
        byFailures.operations.map(row => [row.operationId, row.failureRate, row.errors]),
        [['chat.invoke', 0.8, { OperationDenied: 4 }]],
      )

      const slowest = yield* kernel.invoke(analyticsOperations, { last: '24h', sort: 'slowest' })
      assert.deepStrictEqual(
        others(slowest.operations).map(row => [row.operationId, row.maxMs, row.totalMs]),
        [
          ['chat.invoke', 900, 940],
          ['usage.record', 2, 10],
        ],
      )
      assert.deepStrictEqual(slowest.slowest[0], {
        operationId: 'chat.invoke',
        caller: 'local',
        via: null,
        durationMs: 900,
        startedAt: now - 7_000,
        thread: 'slow-thread',
      })

      const one = yield* kernel.invoke(analyticsOperations, { operation: 'chat.invoke' })
      assert.deepStrictEqual(
        one.operations.map(row => row.operationId),
        ['chat.invoke'],
      )
    }).pipe(Effect.provide(services())),
  )

  // 2026-12-25, 10:00 to 11:00 on the live server: 1,676 `messages.list` calls and 131 s had no caller name, the largest group.
  it.effect('a call no traced work made names the surface it arrived on, else the work around it', () =>
    Effect.gen(function* () {
      const now = 1_766_000_000_000
      yield* TestClock.setTime(now)
      const { spans, tracer } = recordingTracer()
      const traced = yield* makeKernel([tracingPlugin, usagePlugin, chatPlugin])
      const call = (channel?: 'web' | 'cli') =>
        traced
          .invoke(chatInvoke, { prompt: 'hi', costMicros: 0 })
          .pipe(withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'c', ...(channel === undefined ? {} : { channel }) }))
      const calls = Effect.all([call('web'), call('web'), call('web'), call('web'), call('cli'), call('cli'), call('cli')], { discard: true })
      yield* calls.pipe(Effect.withTracer(tracer))
      // A server's own span, of another tracer, is around the call: it is no part of the trace, but its name is known.
      yield* Effect.all([call(), call()], { discard: true }).pipe(Effect.withTracer(tracer), Effect.withSpan('threads start pass'))
      yield* call().pipe(Effect.withTracer(tracer))

      yield* seeded(spans)
      const kernel = yield* reader()
      const { operations } = yield* kernel.invoke(analyticsOperations, { operation: 'chat.invoke' })
      assert.deepStrictEqual(
        operations[0]?.topCallers.map(row => [row.caller, row.via, row.calls]),
        [
          ['local', 'from web', 4],
          ['local', 'from cli', 3],
          ['local', 'threads start pass', 2],
          ['local', null, 1],
        ],
      )
      assert.isTrue(spans.filter(span => span.name === 'op chat.invoke').every(span => span.parentSpanId === undefined))
    }).pipe(Effect.provide(services())),
  )

  it.effect('a traced call names the work it was made from', () =>
    Effect.gen(function* () {
      const seen: Array<FinishedSpan> = []
      const tracer = exportingTracer({ export: span => seen.push(span) })
      yield* Effect.void.pipe(Effect.withSpan('op runs.list'), Effect.withSpan('delegation stalled sweep'), Effect.withTracer(tracer))
      assert.deepStrictEqual(
        seen.map(span => [span.name, span.parentName]),
        [
          ['op runs.list', 'delegation stalled sweep'],
          ['delegation stalled sweep', undefined],
        ],
      )
    }),
  )

  // Planted fault: drop `channel` from the span (tracing.ts) and the split below is empty.
  it.effect('says through which channel an operation was called, after the spans are gone', () =>
    Effect.gen(function* () {
      const on = (channel?: 'web' | 'cli') =>
        withInvocation({ participant: { id: 'ana', kind: 'human' }, scope: {}, correlationId: 'c', ...(channel === undefined ? {} : { channel }) })
      const prompt = { prompt: 'hi', costMicros: 1 }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([makeTracingPlugin({ store: { maxSpans: 1 } }), usagePlugin, chatPlugin])
          yield* kernel.invoke(chatInvoke, prompt).pipe(on('web'))
          yield* kernel.invoke(chatInvoke, prompt).pipe(on('web'))
          yield* kernel.invoke(chatInvoke, prompt).pipe(on('cli'))
          // Work a server does on its own names no channel: counted as such, never as unknown.
          yield* kernel.invoke(chatInvoke, prompt).pipe(on())
        }),
      )
      const kernel = yield* reader()
      const { operations } = yield* kernel.invoke(analyticsOperations, {})
      const rowOf = (operationId: string) => operations.find(row => row.operationId === operationId)
      assert.deepStrictEqual(rowOf('chat.invoke')?.channels, { web: 2, background: 1, cli: 1 })
      // `chat.invoke` records its cost through `usage.record`: a nested call keeps the channel.
      assert.deepStrictEqual(rowOf('usage.record')?.channels, { web: 2, background: 1, cli: 1 })
    }).pipe(Effect.provide(services())),
  )
})
