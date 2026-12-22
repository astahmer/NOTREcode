import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { type UsageRecordInput, usageRecord } from '@notrecode/runtime-contracts/usage'
import { Effect, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { usageQuotaRises } from '../src/usage-contracts.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { usagePlugin } from '../src/usage-plugin.ts'

/**
 * Owner, 2026-12-19: an account's quota was drained "right now" with no NOTREcode call on it. `usage.quotaRises` puts
 * each rise of a quota window next to the calls recorded on that account while it rose: a rise with none was spent
 * outside NOTREcode.
 */

const minute = 60_000
const reset = 1_000 * minute

const window = (usedPercent: number, resetsAt = reset) => ({ id: 'primary', label: 'Session', kind: 'session', usedPercent, resetsAt, windowMinutes: 300 })

/** ai-accounts' recorded readings as `usage.quotaRises` reads them by id: 10 %, 40 % (a call meanwhile), 90 % (none). */
const quotaHistoryStub = defineOperation({
  id: 'accounts.quotaHistory',
  kind: 'query',
  description: 'Recorded quota readings.',
  input: Schema.Struct({ account: Schema.String, from: Schema.Number, to: Schema.Number }),
  output: Schema.Struct({
    readings: Schema.Array(Schema.Struct({ firstAt: Schema.Number, lastAt: Schema.Number, windows: Schema.Array(Schema.Unknown) })),
  }),
})
const accounts = definePlugin({
  id: 'accounts-stub',
  version: '1.0.0',
  operations: [quotaHistoryStub],
  setup: Effect.succeed([
    contribute(quotaHistoryStub).impl({
      name: 'stub',
      run: () =>
        Effect.succeed({
          readings: [
            { firstAt: 10 * minute, lastAt: 20 * minute, windows: [window(10)] },
            { firstAt: 30 * minute, lastAt: 40 * minute, windows: [window(40)] },
            { firstAt: 50 * minute, lastAt: 60 * minute, windows: [window(90)] },
            // The window reset: a new allowance at 5 %, read before any call.
            { firstAt: 2_000 * minute, lastAt: 2_000 * minute, windows: [window(5, 2 * reset)] },
          ],
        }),
    }),
  ]),
})

const call: UsageRecordInput = {
  provider: 'codex',
  model: 'codex/gpt',
  account: 'codex-a',
  inputTokens: 100,
  outputTokens: 10,
  cachedTokens: 0,
  costMicros: 0,
  measured: true,
}

const store = sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))

describe('usage.quotaRises', () => {
  it.effect('puts each rise next to the calls recorded while it rose', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin, accounts])
      yield* TestClock.setTime(25 * minute)
      yield* kernel.invoke(usageRecord, call).pipe(withInvocation(agent('agent:a', { scope: { thread: 't1' }, correlationId: 'c' })))
      // Another account's call while the second rise happened: not this account's.
      yield* TestClock.setTime(45 * minute)
      yield* kernel.invoke(usageRecord, { ...call, account: 'codex-b' }).pipe(withInvocation(agent('agent:a', { correlationId: 'c' })))

      const answer = yield* kernel.invoke(usageQuotaRises, { account: 'codex-a', from: 0, to: 3_000 * minute })
      assert.strictEqual(answer.readings?.length, 4)
      assert.deepStrictEqual(
        answer.rises.map(rise => [rise.window, rise.from, rise.to, rise.fromPercent, rise.toPercent, rise.requests]),
        [
          ['primary', 20 * minute, 30 * minute, 10, 40, 1],
          ['primary', 40 * minute, 50 * minute, 40, 90, 0],
          ['primary', reset, 2_000 * minute, 0, 5, 0],
        ],
      )
    }).pipe(Effect.provide(store)),
  )

  it.effect('reads no quota without the accounts plugin, never an empty history', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const answer = yield* kernel.invoke(usageQuotaRises, { account: 'codex-a', from: 0, to: minute })
      assert.deepStrictEqual(answer, { readings: null, rises: [] })
    }).pipe(Effect.provide(store)),
  )
})
