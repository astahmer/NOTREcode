import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import type { UsageEntry, UsageQuery } from '@notrecode/runtime-contracts/usage'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { archiveUsage, pruneArchivedUsage, restoreUsage } from '../src/usage-archive.ts'
import { UsageDashboards } from '../src/usage-dashboard.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { UsageStore } from '../src/usage-store.ts'

const now = Date.UTC(2026, 11, 20, 12)
const day = 86_400_000
/** The archive takes the calls before this day. */
const cutoff = Date.UTC(2026, 10, 20)

const call = (at: number, over: Partial<UsageEntry> = {}): UsageEntry => ({
  provider: 'anthropic',
  model: 'opus',
  participant: 'agent:a',
  thread: 'th-1',
  account: 'work',
  project: '/a',
  inputTokens: 100,
  outputTokens: 20,
  cachedTokens: 60,
  cacheWriteTokens: 5,
  reasoningTokens: 3,
  costMicros: 1000,
  measured: true,
  purpose: 'agent',
  outcome: 'succeeded',
  durationMs: 900,
  ttftMs: 200,
  reason: null,
  at,
  ...over,
})
const { thread: _thread, ...withoutThread } = call(Date.UTC(2026, 9, 5, 8, 20))

const calls: ReadonlyArray<UsageEntry> = [
  call(Date.UTC(2026, 9, 5, 8)),
  call(Date.UTC(2026, 9, 5, 8, 10), {
    modelCalls: 4,
    cacheMisses: { newText: 30, compaction: 10, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 },
  }),
  withoutThread,
  call(Date.UTC(2026, 9, 5, 9), { thread: 'th-2', participant: 'agent:b', outcome: 'failed', measured: false, durationMs: null, ttftMs: null }),
  call(Date.UTC(2026, 9, 6, 9), { thread: 'th-2', participant: 'agent:b', account: null, project: null, purpose: null, model: 'haiku', outputTokens: 0 }),
  call(Date.UTC(2026, 10, 19, 23), { thread: 'th-1', durationMs: 100, ttftMs: 300 }),
  call(Date.UTC(2026, 11, 1), { thread: 'th-1', costMicros: 7 }),
  call(Date.UTC(2026, 11, 2), { thread: 'th-3', costMicros: 9 }),
]

const database = Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: ':memory:' }))
const directory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'archive', 'usage')
})
const recorded = Effect.gen(function* () {
  const store = yield* UsageStore
  yield* Effect.forEach(calls, entry => store.append(entry))

  return { store, directory: yield* directory }
})
const archivedAndPruned = (into: string) => Effect.andThen(archiveUsage({ olderThanDays: 30, now, directory: into }), pruneArchivedUsage({ directory: into }))

/** What the version before kept of the archived days: the hourly sums with no thread or participant. */
const asBefore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`INSERT INTO usage_hourly SELECT strftime('%Y-%m-%dT%H:00', at / 1000, 'unixepoch'), provider, model, COALESCE(account, ''), COALESCE(project, ''),
      COALESCE(purpose, 'other'), outcome, COALESCE(source, ''), SUM(calls), SUM(model_calls), SUM(input_tokens), SUM(output_tokens), SUM(cached_tokens),
      SUM(cache_write_tokens), SUM(reasoning_tokens), SUM(cost_micros), SUM(estimated_calls), SUM(timed_calls), SUM(duration_ms), 0, SUM(ttft_calls), SUM(ttft_ms), 0
    FROM usage_hours WHERE at < ${cutoff} GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`
  yield* sql`DELETE FROM usage_hours WHERE at < ${cutoff}`
})

const queries: ReadonlyArray<UsageQuery> = [
  { groupBy: 'thread' },
  { groupBy: 'participant' },
  { groupBy: 'thread', thread: 'th-1' },
  { groupBy: 'thread', thread: 'th-2' },
  { groupBy: 'thread', thread: 'th-none' },
  { groupBy: 'model', thread: 'th-2' },
  { groupBy: 'account', participant: 'agent:b' },
  { groupBy: 'participant', to: Date.UTC(2026, 9, 6) },
  { groupBy: 'thread', account: 'work', from: Date.UTC(2026, 9, 5, 9) },
  { groupBy: 'hour', thread: 'th-1' },
  { groupBy: 'model' },
  { groupBy: 'account' },
  { groupBy: 'project' },
]
const overview = (over: { readonly purpose?: 'agent' | 'other'; readonly account?: string } = {}) =>
  Effect.gen(function* () {
    const store = yield* UsageStore
    const plan = UsageDashboards.plan({ from: Date.UTC(2026, 9, 6), to: Date.UTC(2026, 9, 6) + 61 * day, grain: 'day', ...over })
    const drawn = UsageDashboards.fold(plan, yield* store.dashboard(plan))
    const { latenciesUncountedBefore: _latencies, ...rest } = drawn

    // Percentiles need each call: they cover the calls still stored.
    return { ...rest, buckets: rest.buckets.map(({ ttftP50: _a, ttftP90: _b, durationP50: _c, durationP90: _d, ...bucket }) => bucket) }
  })

const views = Effect.gen(function* () {
  const store = yield* UsageStore

  return {
    reports: yield* Effect.forEach(queries, query => store.report(query)),
    timing: yield* Effect.forEach(['th-1', 'th-2'], thread => store.timing({ thread })),
    overview: yield* Effect.all([overview(), overview({ purpose: 'other' }), overview({ account: 'work' })]),
  }
})

describe('calls older than the archive window', () => {
  it.effect('count by thread, by participant and in the Overview as they did before they were archived', () =>
    Effect.gen(function* () {
      const { directory: into } = yield* recorded
      const before = yield* views
      assert.deepInclude(yield* archivedAndPruned(into), { deleted: 6 })
      assert.deepStrictEqual(yield* views, before)
      yield* restoreUsage({ month: '2026-10', directory: into })
      assert.deepStrictEqual(yield* views, before)
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('that kept no thread or participant count everywhere else, and each view that misses them says until when', () =>
    Effect.gen(function* () {
      const { store, directory: into } = yield* recorded
      const whole = yield* overview()
      const byAccount = yield* store.report({ groupBy: 'account' })
      yield* archivedAndPruned(into)
      yield* asBefore

      assert.deepStrictEqual(yield* store.report({ groupBy: 'account' }), byAccount)
      const missing = yield* overview()
      assert.deepStrictEqual(
        [missing.previous, missing.days, missing.shares].map(part => JSON.stringify(part).replaceAll(/"threads":\d+/gu, '')),
        [whole.previous, whole.days, whole.shares].map(part => JSON.stringify(part).replaceAll(/"threads":\d+/gu, '')),
      )
      assert.strictEqual(missing.totals.costMicros, whole.totals.costMicros)
      assert.strictEqual(missing.threadsUncountedBefore, cutoff)

      const before = (query: UsageQuery) => Effect.map(store.report(query), report => report.uncountedBefore)
      assert.strictEqual(yield* before({ groupBy: 'thread' }), cutoff)
      assert.strictEqual(yield* before({ groupBy: 'participant' }), cutoff)
      assert.strictEqual(yield* before({ groupBy: 'model', thread: 'th-1' }), cutoff)
      assert.strictEqual(yield* before({ groupBy: 'thread', thread: 'th-1' }), cutoff)
      assert.strictEqual(yield* before({ groupBy: 'participant', to: Date.UTC(2026, 9, 6) }), Date.UTC(2026, 9, 6))
      // Nothing of the range asked for is missing: no line.
      assert.isUndefined(yield* before({ groupBy: 'participant', from: cutoff }))
      assert.isUndefined(yield* before({ groupBy: 'participant', provider: 'openai' }))
      assert.isUndefined(yield* before({ groupBy: 'account' }))
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('are neither split by run, nor timed per call, nor listed: those answers say from when they start', () =>
    Effect.gen(function* () {
      const { store, directory: into } = yield* recorded
      const plan = UsageDashboards.plan({ from: Date.UTC(2026, 9, 1), to: now, grain: 'day' })
      const read = Effect.all({
        run: Effect.map(store.report({ groupBy: 'run' }), report => report.uncountedBefore),
        runOfThread: Effect.map(store.report({ groupBy: 'run', thread: 'th-3' }), report => report.uncountedBefore),
        latencies: Effect.map(store.dashboard(plan), rows => rows.latenciesUncountedBefore),
        requests: Effect.map(store.requests({}), page => page.uncountedBefore),
        recent: Effect.map(store.requests({ from: cutoff }), page => page.uncountedBefore),
      })
      const nothing = { run: undefined, runOfThread: undefined, latencies: undefined, requests: undefined, recent: undefined }
      assert.deepStrictEqual(yield* read, nothing)
      yield* archivedAndPruned(into)
      assert.deepStrictEqual(yield* read, { ...nothing, run: cutoff, latencies: cutoff, requests: cutoff })
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('are found by their thread or their hour, never by reading every kept hour', () =>
    Effect.gen(function* () {
      yield* UsageStore
      const sql = yield* SqlClient.SqlClient
      const plan = (where: string) =>
        Effect.map(sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN SELECT SUM(calls) FROM usage_hours WHERE ${where}`), steps =>
          steps.map(step => step.detail).join('\n'),
        )
      assert.include(yield* plan(`thread = 'th-1' AND at >= 1 AND at < 2`), 'USING INDEX usage_hours_thread_at (thread=? AND at>? AND at<?)')
      assert.include(yield* plan('at >= 1 AND at < 2'), 'USING INDEX usage_hours_at')
    }).pipe(Effect.provide(database)),
  )
})
