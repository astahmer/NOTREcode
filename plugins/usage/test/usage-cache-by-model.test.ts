import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { agent } from '@notrecode/kernel-test/invocation'
import { type UsageRecordInput, usageRecord } from '@notrecode/runtime-contracts/usage'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { usageDashboard } from '../src/usage-contracts.ts'
import { makeUsagePlugin } from '../src/usage-plugin.ts'
import { memoryUsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'

/**
 * The cache hit of each model in `usage.dashboard` (`cacheByModel`): the four models with the most input tokens in the window,
 * the same whatever the split (`group`), and the same from the SQL store and the memory store. The counts are invented round
 * numbers; the window is three invented days.
 */

const day = 86_400_000
const from = Date.UTC(2026, 11, 15)
const to = from + 3 * day

/** One model's calls on one day, paid by one account, with an invented input and cache split. */
const days: ReadonlyArray<{ readonly model: string; readonly account: string; readonly day: number; readonly input: number; readonly cached: number }> = [
  { model: 'model-a', account: 'acct-1', day: 0, input: 3_000_000, cached: 2_700_000 },
  { model: 'model-a', account: 'acct-2', day: 1, input: 1_000_000, cached: 800_000 },
  { model: 'model-b', account: 'acct-1', day: 0, input: 2_000_000, cached: 1_000_000 },
  { model: 'model-b', account: 'acct-2', day: 2, input: 1_000_000, cached: 900_000 },
  { model: 'model-c', account: 'acct-2', day: 1, input: 1_000_000, cached: 500_000 },
  { model: 'model-d', account: 'acct-1', day: 2, input: 500_000, cached: 250_000 },
  { model: 'model-e', account: 'acct-1', day: 2, input: 100_000, cached: 90_000 },
]

const readAll = Effect.gen(function* () {
  const kernel: KernelShape = yield* makeKernel([makeUsagePlugin()])
  for (const row of days) {
    yield* TestClock.setTime(from + row.day * day + 5 * 3_600_000)
    const record: UsageRecordInput = {
      provider: 'claude-code',
      model: row.model,
      account: row.account,
      inputTokens: row.input,
      outputTokens: 1,
      cachedTokens: row.cached,
      costMicros: 1,
      measured: true,
      purpose: 'agent',
      modelCalls: 300,
    }
    yield* kernel.invoke(usageRecord, record).pipe(withInvocation(agent('agent:a', { scope: {}, correlationId: `${row.model}-${row.day}-${row.account}` })))
  }
  const byModel = yield* kernel.invoke(usageDashboard, { from, to, group: 'model' })
  const byAccount = yield* kernel.invoke(usageDashboard, { from, to, group: 'account' })

  return { byModel: byModel.cacheByModel, byAccount: byAccount.cacheByModel }
})

const sqlStore = sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))

describe('usage.dashboard cacheByModel', () => {
  it.effect('reads the four models with the most input tokens, whatever the split, from the memory store', () =>
    Effect.gen(function* () {
      const { byModel, byAccount } = yield* readAll.pipe(Effect.provide(memoryUsageStore))
      assert.deepStrictEqual(
        byModel.map(each => each.key),
        ['model-a', 'model-b', 'model-c', 'model-d'],
      )
      assert.deepStrictEqual(byAccount, byModel)
      const totals = byModel[0]!.points.reduce((sum, point) => sum + point.inputTokens, 0)
      assert.strictEqual(totals, 4_000_000)
    }),
  )

  it.effect('answers the same from the SQL store as from the memory store, for the model split and the account split', () =>
    Effect.gen(function* () {
      const memory = yield* readAll.pipe(Effect.provide(memoryUsageStore))
      const sql = yield* readAll.pipe(Effect.provide(sqlStore))
      assert.deepStrictEqual(sql, memory)
      assert.isAtMost(sql.byModel.length, 4)
      assert.deepStrictEqual(sql.byAccount, sql.byModel)
    }),
  )
})
