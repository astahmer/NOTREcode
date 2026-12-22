import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Clock, Effect, Layer } from 'effect'
import { analyticsOperations } from '../src/analytics.ts'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import type { FinishedSpan } from '../src/tracer-exporter.ts'
import { makeTraceStore } from '../src/trace-store.ts'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'
import { asBuilder, chatInvoke, chatPlugin } from './fixtures.ts'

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
const seeded = (spans: ReadonlyArray<FinishedSpan>, options: { readonly maxSpans?: number } = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* makeTraceStore(options)
      for (const span of spans) store.exporter.export(span)
    }),
  )

const reader = () => makeKernel([makeTracingPlugin({ store: {} }), usagePlugin, chatPlugin])

describe('analytics.operations', () => {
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
      const answer = yield* kernel.invoke(analyticsOperations, {})
      const chat = answer.operations.find(row => row.operationId === 'chat.invoke')
      assert.deepStrictEqual([chat?.calls, chat?.callers], [3, { agent: 2, human: 1 }])
      assert.strictEqual(answer.countedSince, Math.floor((now - 3 * hour) / hour) * hour)
      // `usage.record` is declared by the loaded usage plugin and never ran: idle, named with its plugin.
      assert.deepInclude(answer.idle, { operationId: 'usage.record', plugin: 'usage' })
      assert.notDeepInclude(answer.idle, { operationId: 'chat.invoke', plugin: 'chat' })
      // A window after the agent's calls keeps only the person's.
      const recent = yield* kernel.invoke(analyticsOperations, { since: now - hour })
      assert.deepStrictEqual(recent.operations.find(row => row.operationId === 'chat.invoke')?.callers, { human: 1 })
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

  // 2026-12-19: the Tools tab ranked threads.model, host.where and workspaces.changes at a 5.2 s p95: every one was a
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
})
