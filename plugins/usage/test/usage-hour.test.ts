import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { UsageQuery, type UsageRecordInput, type UsageReport, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { memoryUsageStore, type UsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { usagePlugin } from '../src/usage-plugin.ts'
import { usageLine } from '../src/usage-lines.ts'

/**
 * An hourly report totals each UTC hour: the key is the hour's start in epoch milliseconds, printed as the ISO hour,
 * so a day of spend reads as one row per hour it was made in. The hour is the one breakdown no entry carries, so it is
 * the store that derives it — the memory store and the SQL store must derive it the same way, from the entry's `at`.
 */

const HOUR = 3_600_000
const TEN_AM = Date.UTC(2026, 11, 1, 10, 0, 0)

/** The query through the operation's own Schema: the CLI boundary decodes it, and so does a test that asks for a key. */
const query = (groupBy: string) => Schema.decodeUnknownSync(UsageQuery)({ groupBy })

const sqlStore = sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))

const call = (overrides: Partial<UsageRecordInput>): UsageRecordInput => ({
  provider: 'scripted',
  model: 'm/a',
  inputTokens: 10,
  outputTokens: 4,
  cachedTokens: 2,
  cacheWriteTokens: 0,
  costMicros: 0,
  measured: true,
  ...overrides,
})

/** Records each row at its own `at` (the record stamps the Effect clock) and returns the whole grouped report. */
const reportAt = (store: Layer.Layer<UsageStore, unknown>, rows: ReadonlyArray<readonly [number, UsageRecordInput]>, groupBy: string) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([usagePlugin])
    for (const [at, row] of rows) {
      yield* TestClock.setTime(at)
      yield* kernel.invoke(usageRecord, row)
    }
    return yield* kernel.invoke(usageReport, query(groupBy))
  }).pipe(Effect.provide(store))

/** The same rows on both stores, the last call of one hour and the first of the next one second apart. */
const rows: ReadonlyArray<readonly [number, UsageRecordInput]> = [
  [TEN_AM + 5 * 60_000, call({ costMicros: 5 })],
  [TEN_AM + 59 * 60_000, call({ costMicros: 7 })],
  [TEN_AM + HOUR, call({ costMicros: 11 })],
]

const bothStores = (groupBy: string) =>
  Effect.gen(function* () {
    const memory = yield* reportAt(memoryUsageStore, rows, groupBy)
    const sql = yield* reportAt(sqlStore, rows, groupBy)

    return { memory, sql }
  })

const keys = (report: UsageReport) => report.groups.map(group => group.key)

describe('usage groups by hour', () => {
  it.effect('totals the calls inside one UTC hour under the hour start, on the memory and the SQL store', () =>
    Effect.gen(function* () {
      const { memory, sql } = yield* bothStores('hour')
      assert.deepStrictEqual(keys(sql), [String(TEN_AM), String(TEN_AM + HOUR)])
      assert.deepStrictEqual(memory, sql)
      assert.deepStrictEqual(
        memory.groups.map(group => [group.key, group.calls, group.costMicros]),
        [
          [String(TEN_AM), 2, 12],
          [String(TEN_AM + HOUR), 1, 11],
        ],
      )
    }),
  )

  it('prints an hour key as the ISO hour it starts', () => {
    const first = {
      key: String(TEN_AM),
      calls: 2,
      modelCalls: 2,
      inputTokens: 20,
      outputTokens: 8,
      cachedTokens: 4,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costMicros: 12,
      estimatedCalls: 0,
    }
    assert.isTrue(usageLine(first, 'hour').startsWith('2026-12-01T10:00Z\t2 calls'))
  })
})
