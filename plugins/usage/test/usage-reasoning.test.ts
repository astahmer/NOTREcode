import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Layer } from 'effect'
import { type UsageRecordInput, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { memoryUsageStore, UsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { usagePlugin } from '../src/usage-plugin.ts'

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

describe.each(stores)('reasoning tokens on the %s store', (_, store) => {
  it.effect('record keeps the reasoning share of the output and report sums it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const first = yield* kernel.invoke(usageRecord, call({ outputTokens: 100, reasoningTokens: 60, costMicros: 5 }))
      assert.strictEqual(first.reasoningTokens, 60)
      yield* kernel.invoke(usageRecord, call({ outputTokens: 50, reasoningTokens: 20, costMicros: 5 }))
      const report = yield* kernel.invoke(usageReport, { groupBy: 'model' })
      assert.deepInclude(report.groups[0], { key: 'small', outputTokens: 150, reasoningTokens: 80 })
    }).pipe(Effect.provide(store())),
  )

  it.effect('a call that reports none counts zero, never a missing field', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ outputTokens: 4 }))
      const report = yield* kernel.invoke(usageReport, { groupBy: 'provider' })
      assert.deepInclude(report.groups[0], { outputTokens: 4, reasoningTokens: 0 })
    }).pipe(Effect.provide(store())),
  )
})
