import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type UsageCorrection, usageCorrectCopies, usageRecord } from '@notrecode/runtime-contracts/usage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { statementPlans } from '@notrecode/storage/testing'
import { usagePlugin } from '@notrecode/usage'
import { memoryUsageStore } from '@notrecode/usage/store'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { budgetsPlugin, budgetsStatus } from '../src/index.ts'

const call = { provider: 'anthropic', model: 'opus', participant: 'agent:claude-code', thread: 't1', measured: true, cachedTokens: 0 }
const total = { inputTokens: 9_000, outputTokens: 500, costMicros: 70 }
const spent = { inputTokens: 100, outputTokens: 20, costMicros: 3 }

describe('a stored call whose amounts were corrected', () => {
  it.live('changes that call in the budget and nothing else, by index, and changes back', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        usagePlugin,
        budgetsPlugin({ budgets: [{ id: 'daily', scope: 'installation', metric: 'tokens', window: 'day', limit: 100_000 }] }),
      ])
      const sql = yield* SqlClient.SqlClient
      const spentToday = Effect.map(kernel.invoke(budgetsStatus, { id: 'daily' }), ([status]) => status?.spent)
      const facts = sql<{ readonly tokens: number; readonly cost: number }>`SELECT tokens, cost_micros AS cost FROM budget_spend ORDER BY seq`
      const { at } = yield* kernel.invoke(usageRecord, { ...call, ...total })
      yield* kernel.invoke(usageRecord, { ...call, ...spent })
      assert.strictEqual(yield* spentToday, 9_620)

      const correction: UsageCorrection = { id: 1, at, run: null, thread: 't1', participant: call.participant, model: call.model, from: total, to: spent }
      const plans = yield* statementPlans(sql, kernel.invoke(usageCorrectCopies, correction), statement => statement.startsWith('UPDATE budget_spend'))
      assert.lengthOf(plans, 1)
      assert.include(plans[0]?.steps.join('\n'), 'SEARCH budget_spend USING INDEX budget_spend_at (at=?)')
      assert.notInclude(plans[0]?.steps.join('\n'), 'SCAN budget_spend')
      assert.strictEqual(yield* spentToday, 240, 'the kept total is read again')
      assert.deepStrictEqual(yield* facts, [
        { tokens: 120, cost: 3 },
        { tokens: 120, cost: 3 },
      ])

      // A call no budget counted, such as one from before the plugin was on, changes nothing here.
      yield* kernel.invoke(usageCorrectCopies, { ...correction, at: at - 1 })
      assert.strictEqual(yield* spentToday, 240)

      yield* kernel.invoke(usageCorrectCopies, { ...correction, from: spent, to: total })
      assert.strictEqual(yield* spentToday, 9_620)
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }), memoryUsageStore))),
  )
})
