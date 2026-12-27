import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { type UsageRecordInput, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { SubscriptionPrice } from '../src/settings.ts'
import { memoryUsageStore, UsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { usagePlugin } from '../src/usage-plugin.ts'
import { usageRequests } from '../src/usage-contracts.ts'
import { agent } from '@notrecode/kernel-test/invocation'

const call = (overrides: Partial<UsageRecordInput>): UsageRecordInput => ({
  provider: 'scripted',
  model: 'small',
  inputTokens: 10,
  outputTokens: 4,
  cachedTokens: 2,
  cacheWriteTokens: 0,
  costMicros: 0,
  measured: true,
  ...overrides,
})

const stores: ReadonlyArray<readonly [string, () => Layer.Layer<UsageStore, unknown>]> = [
  ['memory', () => memoryUsageStore],
  ['sql', () => sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))],
]

describe.each(stores)('usage on the %s store', (_, store) => {
  it.effect('record defaults participant and thread from the caller and stamps the clock time', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* TestClock.adjust('5 seconds')
      const entry = yield* kernel
        .invoke(usageRecord, call({ costMicros: 7 }))
        .pipe(withInvocation(agent('agent:a', { scope: { thread: 'th-1' }, correlationId: 'c' })))
      assert.deepStrictEqual({ participant: entry.participant, thread: entry.thread, at: entry.at }, { participant: 'agent:a', thread: 'th-1', at: 5_000 })
      assert.deepInclude(entry, { account: null, project: null })
      const explicit = yield* kernel.invoke(usageRecord, call({ costMicros: 1, participant: 'human:me' }))
      assert.deepStrictEqual({ participant: explicit.participant, hasThread: 'thread' in explicit }, { participant: 'human:me', hasThread: false })
    }).pipe(Effect.provide(store())),
  )

  it.effect('record takes the account and project it is given, and the caller’s project scope when it names none', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const named = yield* kernel.invoke(usageRecord, call({ account: 'claude-work', project: '/src/notrecode' }))
      assert.deepInclude(named, { account: 'claude-work', project: '/src/notrecode' })
      const scoped = yield* kernel
        .invoke(usageRecord, call({}))
        .pipe(withInvocation(agent('agent:a', { scope: { project: '/src/other', thread: 'th-1' }, correlationId: 'c' })))
      assert.deepInclude(scoped, { account: null, project: '/src/other', thread: 'th-1' })
    }).pipe(Effect.provide(store())),
  )

  it.effect('report groups by provider, account and project, and filters on them', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ provider: 'anthropic', model: 'anthropic/opus', account: 'claude-work', project: '/src/a', costMicros: 10 }))
      yield* kernel.invoke(
        usageRecord,
        call({ provider: 'anthropic', model: 'anthropic/haiku', account: 'claude-work', project: '/src/b', costMicros: 100, measured: false }),
      )
      yield* kernel.invoke(usageRecord, call({ provider: 'openai', model: 'openai/gpt', account: 'openai-api', project: '/src/a', costMicros: 1 }))
      // A thread with no project and a provider billed directly: both group under `null`, never under a made-up name.
      yield* kernel.invoke(usageRecord, call({ provider: 'scripted', model: 'scripted/default', costMicros: 7 }))

      const byProvider = yield* kernel.invoke(usageReport, { groupBy: 'provider' })
      assert.deepStrictEqual(
        byProvider.groups.map(group => [group.key, group.calls, group.costMicros]),
        [
          ['anthropic', 2, 110],
          ['openai', 1, 1],
          ['scripted', 1, 7],
        ],
      )
      const byAccount = yield* kernel.invoke(usageReport, { groupBy: 'account' })
      assert.deepStrictEqual(
        byAccount.groups.map(group => [group.key, group.calls, group.estimatedCalls]),
        [
          [null, 1, 0],
          ['claude-work', 2, 1],
          ['openai-api', 1, 0],
        ],
      )
      const byProject = yield* kernel.invoke(usageReport, { groupBy: 'project' })
      assert.deepStrictEqual(
        byProject.groups.map(group => [group.key, group.costMicros]),
        [
          [null, 7],
          ['/src/a', 11],
          ['/src/b', 100],
        ],
      )
      // The filters narrow across every dimension, not just the grouped one.
      const workOnA = yield* kernel.invoke(usageReport, { groupBy: 'model', account: 'claude-work', project: '/src/a' })
      assert.deepStrictEqual(
        workOnA.groups.map(group => [group.key, group.costMicros]),
        [['opus', 10]],
      )
      const anthropicOnly = yield* kernel.invoke(usageReport, { groupBy: 'account', provider: 'anthropic' })
      assert.deepStrictEqual(
        anthropicOnly.groups.map(group => [group.key, group.calls]),
        [['claude-work', 2]],
      )
    }).pipe(Effect.provide(store())),
  )

  it.effect('report groups by participant, thread or model, filters, and counts estimated calls', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ participant: 'a', thread: 't1', model: 'small', costMicros: 10 }))
      yield* kernel.invoke(usageRecord, call({ participant: 'a', thread: 't2', model: 'large', costMicros: 100, measured: false }))
      yield* kernel.invoke(usageRecord, call({ participant: 'b', model: 'small', costMicros: 1 }))

      const byParticipant = yield* kernel.invoke(usageReport, { groupBy: 'participant' })
      assert.deepStrictEqual(byParticipant.groups, [
        {
          key: 'a',
          calls: 2,
          modelCalls: 2,
          inputTokens: 20,
          outputTokens: 8,
          cachedTokens: 4,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costMicros: 110,
          estimatedCalls: 1,
        },
        {
          key: 'b',
          calls: 1,
          modelCalls: 1,
          inputTokens: 10,
          outputTokens: 4,
          cachedTokens: 2,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costMicros: 1,
          estimatedCalls: 0,
        },
      ])
      const byThread = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
      assert.deepStrictEqual(
        byThread.groups.map(group => [group.key, group.costMicros]),
        [
          [null, 1],
          ['t1', 10],
          ['t2', 100],
        ],
      )
      const smallOfA = yield* kernel.invoke(usageReport, { groupBy: 'model', participant: 'a', model: 'small' })
      assert.deepStrictEqual(
        smallOfA.groups.map(group => [group.key, group.calls]),
        [['small', 1]],
      )
    }).pipe(Effect.provide(store())),
  )

  it.effect('report covers a time range: from inclusive, to exclusive', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ costMicros: 1 }))
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(usageRecord, call({ costMicros: 10 }))
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(usageRecord, call({ costMicros: 100 }))
      const costIn = (range: { readonly from?: number; readonly to?: number }) =>
        kernel.invoke(usageReport, { groupBy: 'model', ...range }).pipe(Effect.map(report => report.groups.map(group => group.costMicros)))
      assert.deepStrictEqual(yield* costIn({ from: 1_000, to: 2_000 }), [10])
      assert.deepStrictEqual(yield* costIn({ from: 1_000 }), [110])
      assert.deepStrictEqual(yield* costIn({ to: 1_000 }), [1])
      assert.deepStrictEqual(yield* costIn({ from: 5_000 }), [])
    }).pipe(Effect.provide(store())),
  )

  it.effect('requests lists calls newest first with their outcome and timing, filters by purpose and text, and counts every outcome', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(
        usageRecord,
        call({ model: 'anthropic/opus', account: 'claude-work', purpose: 'agent', durationMs: 900, ttftMs: 300, reason: 'stop' }),
      )
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(
        usageRecord,
        call({ model: 'openai/gpt', project: '/src/100%_done', purpose: 'compaction', outcome: 'failed', reason: 'overloaded' }),
      )
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(usageRecord, call({ model: 'anthropic/haiku', outcome: 'aborted' }))
      const all = yield* kernel.invoke(usageRequests, {})
      assert.deepStrictEqual(
        all.requests.map(entry => [entry.model, entry.outcome, entry.purpose, entry.durationMs, entry.ttftMs, entry.reason]),
        [
          ['anthropic/haiku', 'aborted', 'other', null, null, null],
          ['openai/gpt', 'failed', 'compaction', null, null, 'overloaded'],
          ['anthropic/opus', 'succeeded', 'agent', 900, 300, 'stop'],
        ],
      )
      assert.deepStrictEqual([all.total, all.outcomes], [3, { succeeded: 1, failed: 1, aborted: 1 }])
      // Text matches the model, account or project, and a `%` or `_` in it is a character, never a wildcard.
      const claude = yield* kernel.invoke(usageRequests, { search: 'CLAUDE' })
      assert.deepStrictEqual(
        claude.requests.map(entry => entry.model),
        ['anthropic/opus'],
      )
      const literal = yield* kernel.invoke(usageRequests, { search: '100%_' })
      assert.deepStrictEqual(
        literal.requests.map(entry => entry.model),
        ['openai/gpt'],
      )
      assert.strictEqual((yield* kernel.invoke(usageRequests, { search: '1000' })).total, 0)
      const other = yield* kernel.invoke(usageRequests, { purpose: 'other' })
      assert.deepStrictEqual(
        other.requests.map(entry => entry.model),
        ['anthropic/haiku'],
      )
      const page = yield* kernel.invoke(usageRequests, { limit: 1, offset: 1 })
      assert.deepStrictEqual(
        page.requests.map(entry => entry.model),
        ['openai/gpt'],
      )
      const window = yield* kernel.invoke(usageRequests, { from: 1_000, to: 2_000 })
      assert.deepStrictEqual(
        window.requests.map(entry => entry.model),
        ['openai/gpt'],
      )
    }).pipe(Effect.provide(store())),
  )

  it.effect('rejects negative or fractional counts at the boundary', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const error = yield* Effect.flip(kernel.invokeEncoded('usage.record', call({ costMicros: -1 })))
      assert.strictEqual(error._tag, 'InvalidInput')
      const fractional = yield* Effect.flip(kernel.invokeEncoded('usage.record', { ...call({ costMicros: 1 }), inputTokens: 1.5 }))
      assert.strictEqual(fractional._tag, 'InvalidInput')
    }).pipe(Effect.provide(store())),
  )
})

describe('sqlUsageStore', () => {
  it.effect('keeps usage across store rebuilds on the same database and migrates once', () =>
    Effect.gen(function* () {
      const first = yield* makeKernel([usagePlugin]).pipe(Effect.provide(sqlUsageStore))
      yield* first.invoke(usageRecord, call({ costMicros: 3 }))
      const second = yield* makeKernel([usagePlugin]).pipe(Effect.provide(sqlUsageStore))
      const report = yield* second.invoke(usageReport, { groupBy: 'model' })
      assert.deepStrictEqual(
        report.groups.map(group => group.costMicros),
        [3],
      )
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

  // Live clock: the old row makes the first fill of the thread totals pause, and a test clock would hold it there.
  it.live('a row written before the account and project columns existed groups under null, never a guess', () =>
    Effect.gen(function* () {
      // The database as migration 002 left it: the old recorder's row, and the migration ledger that says 001 and 002 ran.
      // It runs on the same in-memory connection the store then builds over, so the store's 003 is what the read sees.
      const legacy = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE _migrations (plugin TEXT NOT NULL, id TEXT NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (plugin, id))`
        yield* sql`CREATE TABLE usage_entries (
          id INTEGER PRIMARY KEY,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          participant TEXT NOT NULL,
          thread TEXT,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cached_tokens INTEGER NOT NULL,
          cost_micros INTEGER NOT NULL,
          measured INTEGER NOT NULL,
          at INTEGER NOT NULL,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0
        )`
        yield* sql`CREATE INDEX usage_entries_at ON usage_entries (at)`
        yield* sql`INSERT INTO _migrations (plugin, id, applied_at) VALUES ('observability', '001_usage_entries', 1), ('observability', '002_usage_cache_writes', 2)`
        yield* sql`INSERT INTO usage_entries (provider, model, participant, thread, input_tokens, output_tokens, cached_tokens, cost_micros, measured, at)
          VALUES ('anthropic', 'anthropic/opus', 'agent:a', 'th-old', 100, 10, 0, 42, 1, 1000)`

        // The store migrates when it builds: 003 adds the columns, and the old row keeps null for both.
        const kernel = yield* makeKernel([usagePlugin]).pipe(Effect.provide(sqlUsageStore))
        const byAccount = yield* kernel.invoke(usageReport, { groupBy: 'account' })
        assert.deepStrictEqual(
          byAccount.groups.map(group => [group.key, group.calls, group.costMicros]),
          [[null, 1, 42]],
        )
        const byProject = yield* kernel.invoke(usageReport, { groupBy: 'project' })
        assert.deepStrictEqual(
          byProject.groups.map(group => [group.key, group.calls]),
          [[null, 1]],
        )
        // And a fresh row under the same store carries both.
        yield* kernel.invoke(usageRecord, call({ account: 'claude-work', project: '/src/a', costMicros: 8 }))
        const after = yield* kernel.invoke(usageReport, { groupBy: 'project' })
        assert.deepStrictEqual(
          after.groups.map(group => [group.key, group.costMicros]),
          [
            [null, 42],
            ['/src/a', 8],
          ],
        )
      })
      yield* legacy.pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' })))
    }),
  )
})

describe('Claude Code turns filed under the alias they were started with', () => {
  it.effect('read under the full id once the store opens', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const openStore = Effect.gen(function* () {
        yield* UsageStore
      }).pipe(Effect.provide(sqlUsageStore))
      yield* openStore
      yield* sql`INSERT INTO usage_entries (provider, model, participant, input_tokens, output_tokens, cached_tokens, cost_micros, measured, at)
        VALUES ('claude-code', 'opus', 'agent:a', 10, 1, 0, 0, 1, 1), ('scripted', 'opus', 'agent:a', 10, 1, 0, 0, 1, 2)`
      yield* sql`DELETE FROM _migrations WHERE plugin = 'observability' AND id = '013_usage_claude_code_opus_alias'`
      // A home that has this step ahead has no hourly sums yet, nor their guard on the calls.
      yield* sql`DROP TRIGGER usage_hours_sealed`
      yield* openStore
      const rows = yield* sql<{ readonly model: string }>`SELECT model FROM usage_entries ORDER BY at`
      assert.deepStrictEqual(
        rows.map(row => row.model),
        ['claude-opus-5-5', 'opus'],
      )
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )
})

describe('usage.subscriptions prices', () => {
  const decode = Schema.decodeUnknownOption(SubscriptionPrice)
  it.effect('take a plan without a rate, one with it, and refuse a rate of 0', () =>
    Effect.sync(() => {
      assert.isTrue(Option.isSome(decode({ amount: 25, currency: 'USD' })))
      assert.isTrue(Option.isSome(decode({ amount: 18, currency: 'EUR', usdPerUnit: 1.08 })))
      // A rate of nothing cannot divide: the setting is refused, so no row divides by it.
      assert.isTrue(Option.isNone(decode({ amount: 18, currency: 'EUR', usdPerUnit: 0 })))
      assert.isTrue(Option.isNone(decode({ amount: 18, currency: 'eur', usdPerUnit: 1.08 })))
    }),
  )
})
