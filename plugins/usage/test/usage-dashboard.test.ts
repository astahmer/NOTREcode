import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { Effect, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { usageDashboard, usageRequests } from '../src/usage-contracts.ts'
import { type UsageRecordInput, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { memoryUsageStore, UsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { UsageDashboards } from '../src/usage-dashboard.ts'
import { makeUsagePlugin, usagePlugin } from '../src/usage-plugin.ts'

/**
 * `usage.dashboard` (the Usage overview, after dshfiles' Usage page): one read answers every chart, on both stores, from
 * calls recorded through `usage.record` at the clock times the test sets. No fixture stands in for a figure.
 */

/** `models.catalog.cost` as the models plugin declares it, as far as the dashboard uses it. */
const catalogCost = defineOperation({
  id: 'models.catalog.cost',
  kind: 'query',
  description: 'Prices token counts.',
  input: Schema.Struct({ calls: Schema.Array(Schema.Struct({ model: Schema.String, inputTokens: Schema.Int, outputTokens: Schema.Int })) }),
  output: Schema.Struct({ costs: Schema.Array(Schema.NullOr(Schema.Int)), pricedAt: Schema.NullOr(Schema.Int) }),
})

const day = 86_400_000
const hour = 3_600_000

const call = (overrides: Partial<UsageRecordInput>): UsageRecordInput => ({
  provider: 'anthropic',
  model: 'anthropic/opus',
  inputTokens: 100,
  outputTokens: 10,
  cachedTokens: 60,
  cacheWriteTokens: 20,
  costMicros: 1_000,
  measured: true,
  purpose: 'agent',
  ...overrides,
})

const stores: ReadonlyArray<readonly [string, () => Layer.Layer<UsageStore, unknown>]> = [
  ['memory', () => memoryUsageStore],
  ['sql', () => sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))],
]

/** Records one call at `at` (epoch ms on the test clock), in `thread` when it names one. */
const recordAt = (kernel: KernelShape, at: number, input: Partial<UsageRecordInput> & { readonly thread?: string }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at)
    yield* kernel
      .invoke(usageRecord, call(input))
      .pipe(withInvocation(agent('agent:a', { scope: input.thread === undefined ? {} : { thread: input.thread }, correlationId: 'c' })))
  })

describe.each(stores)('usage.dashboard on the %s store', (_, store) => {
  it.effect('prices each subscription apart: a month is prorated, a model with no price is named beside the sum, and another currency needs its rate', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      // Stands for the models plugin, which depends on this one: 1 micro-dollar a token, no price for `unknown`.
      const prices = definePlugin({
        id: 'prices',
        version: '1.0.0',
        operations: [catalogCost],
        setup: Effect.succeed([
          contribute(catalogCost).impl({
            name: 'prices',
            run: ({ calls }) =>
              Effect.sync(() => {
                asked.push(...calls.map(each => each.model))
                return { costs: calls.map(each => (each.model === 'unknown' ? null : each.inputTokens + each.outputTokens)), pricedAt: 5 * day }
              }),
          }),
        ]),
      })
      const monthMs = (365 / 12) * day
      /** What a month's price comes to for one day: 365 / 12 days a month, as the dashboard prorates it. */
      const perDay = (amount: number) => Math.round((amount * 1_000_000 * day) / monthMs)
      const kernel = yield* makeKernel([
        prices,
        makeUsagePlugin({
          subscriptions: {
            alpha: { amount: 7, currency: 'EUR' },
            beta: { amount: 12, currency: 'USD' },
            gamma: { amount: 36.5, currency: 'USD' },
            delta: { amount: 10, currency: 'EUR', usdPerUnit: 1.1 },
          },
        }),
      ])
      const from = 10 * day
      yield* recordAt(kernel, from - hour, { account: 'alpha' })
      yield* recordAt(kernel, from, { account: 'alpha', costMicros: 0 })
      yield* recordAt(kernel, from, { account: 'beta' })
      yield* recordAt(kernel, from, { account: 'beta', model: 'unknown' })
      yield* recordAt(kernel, from, { account: 'gamma', inputTokens: 2_400_000 - 10 })
      // A failed call that used nothing costs nothing, so its unknown model hides no total.
      yield* recordAt(kernel, from, { account: 'gamma', model: 'unknown', inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 })
      yield* recordAt(kernel, from, { account: 'delta' })
      yield* recordAt(kernel, from, { account: 'direct', model: 'not-a-subscription' })

      const { subscriptions } = yield* kernel.invoke(usageDashboard, { from, to: from + day })
      assert.strictEqual(subscriptions?.pricedAt, 5 * day)
      const row = (account: string) => subscriptions?.rows.find(each => each.account === account)
      assert.lengthOf(subscriptions?.rows ?? [], 4)
      // A plan in euros without a rate keeps its API price and has nothing to compare it with.
      assert.deepInclude(row('alpha'), { apiMicros: 110, plan: { amount: 7, currency: 'EUR' }, timesPlan: null })
      // One model has no price: what is known is summed, and the model is named rather than the whole row turned unknown.
      assert.deepInclude(row('beta'), { apiMicros: 110, unpricedModels: ['unknown'], timesPlan: 110 / perDay(12) })
      // $36.50 a month is $1.20 a day; the day's calls came to $2.40.
      assert.deepInclude(row('gamma'), { apiMicros: 2_400_000, unpricedModels: [], planMicros: 1_200_000, timesPlan: 2 })
      // 10 euros a month at $1.10 a euro: the ratio divides by the dollars the plan costs, not by its euros.
      assert.strictEqual(row('delta')?.timesPlan, 110 / Math.round(perDay(10) * 1.1))
      assert.notInclude(asked, 'not-a-subscription')

      const one = yield* kernel.invoke(usageDashboard, { from, to: from + day, account: 'gamma' })
      assert.deepStrictEqual(
        one.subscriptions?.rows.map(each => each.account),
        ['gamma'],
      )
    }).pipe(Effect.provide(store())),
  )

  it.effect('without the models plugin a used subscription costs an unknown amount, and no subscription draws no estimate', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeUsagePlugin({ subscriptions: { alpha: { amount: 7, currency: 'USD' } } })])
      yield* recordAt(kernel, 10 * day, { account: 'alpha' })
      const { subscriptions } = yield* kernel.invoke(usageDashboard, { from: 10 * day, to: 11 * day })
      assert.strictEqual(subscriptions?.pricedAt, null)
      assert.strictEqual(subscriptions?.rows[0]?.apiMicros, null)
      const none = yield* (yield* makeKernel([usagePlugin])).invoke(usageDashboard, { from: 10 * day, to: 11 * day })
      assert.isUndefined(none.subscriptions)
    }).pipe(Effect.provide(store())),
  )

  it.effect('splits the cache misses by cause, and counts a call that named none as unclassified', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const from = 10 * day
      const none = { newText: 0, compaction: 0, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 }
      yield* recordAt(kernel, from - hour, { cacheMisses: { ...none, newText: 40 } })
      yield* recordAt(kernel, from + hour, { cacheMisses: { ...none, newText: 10, compaction: 30 } })
      yield* recordAt(kernel, from + hour, { cacheMisses: { ...none, newText: 5, expired: 35 } })
      yield* recordAt(kernel, from + 2 * hour, {})
      // More read than sent, as some providers count: no miss, never a negative one.
      yield* recordAt(kernel, from + 2 * hour, { inputTokens: 10 })

      const dashboard = yield* kernel.invoke(usageDashboard, { from, to: from + day })
      assert.deepStrictEqual(dashboard.cacheMisses, {
        current: { ...none, newText: 15, compaction: 30, expired: 35, unclassified: 40 },
        previous: { ...none, newText: 40 },
      })
      const { requests } = yield* kernel.invoke(usageRequests, { from, to: from + hour + 1 })
      assert.deepStrictEqual(
        requests.map(request => request.cacheMisses),
        [
          { ...none, newText: 5, expired: 35 },
          { ...none, newText: 10, compaction: 30 },
        ],
      )
    }).pipe(Effect.provide(store())),
  )

  it.effect('totals the window against the one before it, and splits it by day, model and purpose', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const from = 10 * day
      // The previous window: one call.
      yield* recordAt(kernel, from - day, { costMicros: 500 })
      // This window: two days of calls on two models, one failure, one compaction, two threads.
      yield* recordAt(kernel, from + hour, { thread: 't1', costMicros: 3_000, ttftMs: 100, durationMs: 1_000 })
      yield* recordAt(kernel, from + 2 * hour, { thread: 't1', costMicros: 1_000, ttftMs: 300, durationMs: 3_000 })
      yield* recordAt(kernel, from + 3 * hour, { thread: 't2', model: 'openai/gpt', provider: 'openai', costMicros: 2_000, purpose: 'compaction' })
      yield* recordAt(kernel, from + day + hour, {
        thread: 't2',
        model: 'openai/gpt',
        provider: 'openai',
        outcome: 'failed',
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        costMicros: 0,
        durationMs: 9_000,
      })
      const dashboard = yield* kernel.invoke(usageDashboard, { from, to: from + 2 * day })

      assert.deepStrictEqual(
        [dashboard.previousFrom, dashboard.grain, dashboard.group, dashboard.totals.requests, dashboard.totals.failures, dashboard.totals.threads],
        [8 * day, 'day', 'model', 4, 1, 2],
      )
      assert.deepStrictEqual([dashboard.totals.costMicros, dashboard.previous.costMicros, dashboard.previous.requests], [6_000, 500, 1])

      // Costliest first, in the table and in the series.
      assert.deepStrictEqual(
        dashboard.rows.map(row => [row.key, row.requests, row.threads, row.costMicros]),
        [
          ['opus', 2, 1, 4_000],
          ['gpt', 2, 1, 2_000],
        ],
      )
      assert.deepStrictEqual([dashboard.series, dashboard.other], [['opus', 'gpt'], false])

      // One bar per day of the window, the empty one included.
      const [first, second] = dashboard.buckets
      assert.deepStrictEqual(
        dashboard.buckets.map(bucket => bucket.start),
        [from, from + day],
      )
      assert.deepStrictEqual(
        first?.series.map(amount => amount.costMicros),
        [4_000, 2_000],
      )
      assert.deepStrictEqual([first?.uncachedTokens, first?.cachedTokens, first?.cacheWriteTokens, first?.outputTokens], [3 * 20, 3 * 60, 3 * 20, 3 * 10])
      // Latency is over answered calls only: the failure's nine seconds never reach a percentile.
      assert.deepStrictEqual([first?.ttftP50, first?.ttftP90, first?.durationP50, first?.durationP90], [100, 300, 1_000, 3_000])
      assert.deepStrictEqual([second?.requests, second?.failures, second?.durationP90], [1, 1, null])

      assert.deepStrictEqual(
        dashboard.shares.purpose.map(share => [share.key, share.costMicros]),
        [
          ['agent', 4_000],
          ['compaction', 2_000],
        ],
      )
      assert.deepStrictEqual(
        dashboard.days.map(cell => [cell.start, cell.requests]),
        [
          [from, 3],
          [from + day, 1],
        ],
      )
      assert.deepStrictEqual(
        dashboard.topThreads.map(thread => [thread.thread, thread.costMicros, thread.requests]),
        [
          ['t1', 4_000, 2],
          ['t2', 2_000, 2],
        ],
      )

      // A purpose filter narrows every figure, the previous window included.
      const compaction = yield* kernel.invoke(usageDashboard, { from, to: from + 2 * day, purpose: 'compaction' })
      assert.deepStrictEqual([compaction.totals.requests, compaction.previous.requests], [1, 0])
    }).pipe(Effect.provide(store())),
  )

  it.effect('starts a day bar at the reader’s midnight, adds the long tail under Other, and draws a long window coarser', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const from = 20 * day
      // 23:30 UTC is 01:30 the next day two hours east: the call belongs to the reader's second day.
      yield* recordAt(kernel, from + 23 * hour + hour / 2, { model: 'm/0', costMicros: 1 })
      const east = yield* kernel.invoke(usageDashboard, { from, to: from + 2 * day, utcOffsetMinutes: 120 })
      assert.deepStrictEqual(
        east.days.map(cell => [cell.start, cell.requests]),
        [
          [from - 2 * hour, 0],
          [from + day - 2 * hour, 1],
          [from + 2 * day - 2 * hour, 0],
        ],
      )

      // Eight models: the six costliest are series, the last two add up under Other.
      for (let index = 1; index < 8; index++) yield* recordAt(kernel, from + hour * index, { model: `m/${index}`, costMicros: (index + 1) * 10 })
      const many = yield* kernel.invoke(usageDashboard, { from, to: from + day })
      assert.deepStrictEqual([many.series, many.other], [['m/7', 'm/6', 'm/5', 'm/4', 'm/3', 'm/2'], true])
      assert.deepStrictEqual(many.buckets[0]?.series.at(-1), { requests: 2, tokens: 220, costMicros: 20 + 1 }, 'Other holds m/1 and m/0')

      // Hours over two years would be 17 520 bars: the read draws weeks instead.
      const long = yield* kernel.invoke(usageDashboard, { from, to: from + 730 * day, grain: 'hour' })
      assert.strictEqual(long.grain, 'week')
      assert.isAtMost(long.buckets.length, 366)
      assert.strictEqual(long.days.length, 366, 'the calendar keeps the last 366 days')
    }).pipe(Effect.provide(store())),
  )

  it.effect('files one model under its own id, whichever provider prefix its recorder put in front of it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const from = 40 * day
      yield* recordAt(kernel, from + hour, { provider: 'claude-code', model: 'claude-opus-5-5', costMicros: 1 })
      yield* recordAt(kernel, from + 2 * hour, { provider: 'claude-code', model: 'claude-code/claude-opus-5-5', costMicros: 2 })
      yield* recordAt(kernel, from + 3 * hour, { provider: 'anthropic', model: 'anthropic/claude-opus-5-5', costMicros: 4 })
      yield* recordAt(kernel, from + 4 * hour, { provider: 'openrouter', model: 'anthropic/claude-opus-5-5', costMicros: 8 })

      const dashboard = yield* kernel.invoke(usageDashboard, { from, to: from + day })
      assert.deepStrictEqual(
        dashboard.rows.map(row => [row.key, row.requests, row.costMicros]),
        [
          ['anthropic/claude-opus-5-5', 1, 8],
          ['claude-opus-5-5', 3, 7],
        ],
      )
      const report = yield* kernel.invoke(usageReport, { groupBy: 'model', from, to: from + day })
      assert.deepStrictEqual(report.groups.map(group => [group.key, group.calls]).toSorted(), [
        ['anthropic/claude-opus-5-5', 1],
        ['claude-opus-5-5', 3],
      ])
    }).pipe(Effect.provide(store())),
  )

  it.effect('narrows every figure and the request log to one account', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const from = 50 * day
      yield* recordAt(kernel, from - hour, { account: 'codex-a', costMicros: 7 })
      yield* recordAt(kernel, from + hour, { thread: 't1', account: 'codex-a', costMicros: 3_000 })
      yield* recordAt(kernel, from + 2 * hour, { thread: 't2', account: 'claude-b', costMicros: 1_000 })
      yield* recordAt(kernel, from + 3 * hour, { thread: 't3' })

      const one = yield* kernel.invoke(usageDashboard, { from, to: from + day, account: 'codex-a' })
      assert.deepStrictEqual([one.totals.requests, one.totals.costMicros, one.previous.costMicros], [1, 3_000, 7])
      assert.deepStrictEqual(
        one.topThreads.map(thread => thread.thread),
        ['t1'],
      )
      const log = yield* kernel.invoke(usageRequests, { from, to: from + day, account: 'codex-a' })
      assert.deepStrictEqual([log.total, log.requests.map(entry => entry.thread)], [1, ['t1']])
    }).pipe(Effect.provide(store())),
  )

  it.effect('splits a slot that straddles the window start, and picks latencies by nearest rank over many calls', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const from = 30 * day + 7 * 60_000
      yield* recordAt(kernel, from - 60_000, { costMicros: 5 })
      for (let index = 1; index <= 30; index++) yield* recordAt(kernel, from + index * 1_000, { durationMs: index * 10, ttftMs: 31 - index })
      const dashboard = yield* kernel.invoke(usageDashboard, { from, to: from + day })
      assert.deepStrictEqual([dashboard.totals.requests, dashboard.previous.requests, dashboard.previous.costMicros], [30, 1, 5])
      const [bar] = dashboard.buckets
      assert.deepStrictEqual([bar?.durationP50, bar?.durationP90, bar?.ttftP50, bar?.ttftP90], [150, 270, 15, 27])
    }).pipe(Effect.provide(store())),
  )
})

describe('usage.dashboard on the sql store', () => {
  it.effect('reads the calls of a slot added up, not one row per call', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const from = 40 * day
      for (let index = 0; index < 40; index++) yield* recordAt(kernel, from + index * 10_000, { thread: index % 2 === 0 ? 't1' : 't2' })
      const usage = yield* UsageStore
      const rows = yield* usage.dashboard(UsageDashboards.plan({ from, to: from + day }))
      assert.deepStrictEqual(rows.threads.map(row => [row.thread, row.requests]).toSorted(), [
        ['t1', 20],
        ['t2', 20],
      ])
    }).pipe(Effect.provide(sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))),
  )
})
