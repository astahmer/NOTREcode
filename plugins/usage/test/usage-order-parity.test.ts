import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { UsageQuery, type UsageRecordInput, type UsageReport, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { memoryUsageStore, type UsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { usagePlugin } from '../src/usage-plugin.ts'

/**
 * Both stores answer one shared group report (`usage.report`), so their group order is part of that report's contract:
 * the CLI, the web usage view and an agent read either one without knowing which store is behind it. SQLite sorts a
 * text column by its UTF-8 bytes (`BINARY`), and UTF-8 byte order is Unicode scalar order; JavaScript `<` compares
 * UTF-16 code units, which disagree above the BMP (`U+10000` is `D800 DC00` as UTF-16, so it sorts below `U+E000`
 * there and above it as bytes).
 */

/** The query through the operation's Schema, as the CLI boundary does it: `groupBy` is a closed set of keys. */
const query = (groupBy: UsageGroupBy, model?: string) => Schema.decodeUnknownSync(UsageQuery)({ groupBy, ...(model === undefined ? {} : { model }) })

type UsageGroupBy = 'participant' | 'thread' | 'model' | 'provider' | 'account' | 'project' | 'hour'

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

/** Records `rows` in the given order, each a second apart, and returns the whole grouped report. */
const reportOn = (store: Layer.Layer<UsageStore, unknown>, rows: ReadonlyArray<UsageRecordInput>, groupBy: UsageGroupBy) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([usagePlugin])
    for (const row of rows) {
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(usageRecord, row)
    }
    return yield* kernel.invoke(usageReport, query(groupBy))
  }).pipe(Effect.provide(store))

/** Records each row at its own `at` (the record stamps the clock) and returns the whole grouped report. */
const reportAt = (store: Layer.Layer<UsageStore, unknown>, rows: ReadonlyArray<readonly [number, UsageRecordInput]>, groupBy: UsageGroupBy) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([usagePlugin])
    for (const [at, row] of rows) {
      yield* TestClock.setTime(at)
      yield* kernel.invoke(usageRecord, row)
    }
    return yield* kernel.invoke(usageReport, query(groupBy))
  }).pipe(Effect.provide(store))

const bothStores = (rows: ReadonlyArray<UsageRecordInput>, groupBy: UsageGroupBy) =>
  Effect.gen(function* () {
    const memory = yield* reportOn(memoryUsageStore, rows, groupBy)
    const sql = yield* reportOn(sqlStore, rows, groupBy)

    return { memory, sql }
  })

const keys = (report: UsageReport) => report.groups.map(group => group.key)

describe('usage group order is the same on the memory and the SQL store', () => {
  it.effect('orders a non-BMP group key by Unicode scalar order, as SQLite BINARY does', () =>
    Effect.gen(function* () {
      // Recorded in the order that hides the bug: `U+10000` first, so the memory store's map insertion order already
      // agrees with its own UTF-16 comparison and only the sort decides.
      const rows = [call({ model: 'm/\u{10000}' }), call({ model: 'm/\uE000' }), call({ model: 'm/a' }), call({ model: 'm/\u0001ctl' })]
      const { memory, sql } = yield* bothStores(rows, 'model')
      assert.deepStrictEqual(keys(sql), ['m/\u0001ctl', 'm/a', 'm/\uE000', 'm/\u{10000}'])
      assert.deepStrictEqual(keys(memory), keys(sql))
      assert.deepStrictEqual(memory, sql)
    }),
  )

  it.effect('orders a key that is a prefix of another before it, and keeps totals with their group', () =>
    Effect.gen(function* () {
      const rows = [
        call({ model: 'm/ab', costMicros: 5 }),
        call({ model: 'm/a', costMicros: 7 }),
        call({ model: 'm/a', costMicros: 11 }),
        call({ model: 'm/a\u{10000}' }),
        call({ model: 'm/a\uE000' }),
      ]
      const { memory, sql } = yield* bothStores(rows, 'model')
      assert.deepStrictEqual(keys(sql), ['m/a', 'm/ab', 'm/a\uE000', 'm/a\u{10000}'])
      assert.deepStrictEqual(memory, sql)
      assert.deepStrictEqual(
        memory.groups.map(group => [group.key, group.calls, group.costMicros]),
        [
          ['m/a', 2, 18],
          ['m/ab', 1, 5],
          ['m/a\uE000', 1, 0],
          ['m/a\u{10000}', 1, 0],
        ],
      )
    }),
  )

  it.effect('puts the null key first, then the text keys by scalar order, on a nullable column', () =>
    Effect.gen(function* () {
      const rows = [
        call({ account: '\u{10000}acct' }),
        call({ account: '' }),
        call({ account: 'z' }),
        call({ account: '\uE000acct' }),
        // No account reported: this row groups under null, which SQLite orders first.
        call({}),
      ]
      const { memory, sql } = yield* bothStores(rows, 'account')
      assert.deepStrictEqual(keys(sql), [null, '', 'z', '\uE000acct', '\u{10000}acct'])
      assert.deepStrictEqual(memory, sql)
    }),
  )

  it.effect('keeps the same whole result for a mixed group: nulls, ASCII controls and non-BMP keys together', () =>
    Effect.gen(function* () {
      const rows = [
        call({ thread: '\u{10000}t', measured: false, inputTokens: 3 }),
        call({ thread: '\uE000t', outputTokens: 9 }),
        call({ thread: 'plain' }),
        call({ thread: '\u007Fdel' }),
        call({ thread: '\tTab' }),
        call({ costMicros: 42 }),
        call({ cachedTokens: 0 }),
      ]
      const { memory, sql } = yield* bothStores(rows, 'thread')
      assert.deepStrictEqual(keys(sql), [null, '\tTab', 'plain', '\u007Fdel', '\uE000t', '\u{10000}t'])
      assert.deepStrictEqual(memory, sql)
      assert.deepStrictEqual(
        memory.groups.map(group => [group.key, group.calls, group.inputTokens, group.cachedTokens, group.costMicros, group.estimatedCalls]),
        [
          [null, 2, 20, 2, 42, 0],
          ['\tTab', 1, 10, 2, 0, 0],
          ['plain', 1, 10, 2, 0, 0],
          ['\u007Fdel', 1, 10, 2, 0, 0],
          ['\uE000t', 1, 10, 2, 0, 0],
          ['\u{10000}t', 1, 3, 2, 0, 1],
        ],
      )
    }),
  )

  it.effect('derives the same hour keys on both stores, from entries spread over three hours', () =>
    Effect.gen(function* () {
      const ten = Date.UTC(2026, 11, 1, 10, 0, 0)
      // The last call of an hour and the first of the next one are one millisecond apart, and stay in two groups.
      const rows: ReadonlyArray<readonly [number, UsageRecordInput]> = [
        [ten + 1, call({ account: 'b', costMicros: 3 })],
        [ten + 3_600_000 - 1, call({ account: 'a', costMicros: 5 })],
        [ten + 3_600_000, call({ costMicros: 7 })],
        [ten + 2 * 3_600_000 + 59_999, call({ account: 'a', costMicros: 11 })],
      ]
      const memory = yield* reportAt(memoryUsageStore, rows, 'hour')
      const sql = yield* reportAt(sqlStore, rows, 'hour')
      assert.deepStrictEqual(keys(sql), [String(ten), String(ten + 3_600_000), String(ten + 7_200_000)])
      assert.deepStrictEqual(memory, sql)
      assert.deepStrictEqual(
        memory.groups.map(group => [group.key, group.calls, group.costMicros]),
        [
          [String(ten), 2, 8],
          [String(ten + 3_600_000), 1, 7],
          [String(ten + 7_200_000), 1, 11],
        ],
      )
    }),
  )
})

describe('the model filter takes the names the model report prints', () => {
  const rows = [
    // One model recorded two ways: a CLI runtime's bare id and an import's full id.
    call({ provider: 'claude-code', model: 'opus', costMicros: 1 }),
    call({ provider: 'claude-code', model: 'claude-code/opus', costMicros: 2 }),
    // The same printed name from another provider: one grouped row, so one filter.
    call({ provider: 'copilot', model: 'copilot/opus', costMicros: 4 }),
    // A slash that is not this provider's prefix stays in the name.
    call({ provider: 'openrouter', model: 'copilot/mini', costMicros: 8 }),
    call({ provider: 'copilot', model: 'mini', costMicros: 16 }),
  ]

  for (const [name, store] of [
    ['memory', memoryUsageStore],
    ['SQL', sqlStore],
  ] as const) {
    it.effect(`finds each printed row whole, and a full id as recorded, on the ${name} store`, () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([usagePlugin])
        for (const row of rows) yield* kernel.invoke(usageRecord, row)

        const printed = yield* kernel.invoke(usageReport, query('model'))
        assert.deepStrictEqual(
          printed.groups.map(group => [group.key, group.costMicros]),
          [
            ['copilot/mini', 8],
            ['mini', 16],
            ['opus', 7],
          ],
        )
        for (const group of printed.groups) {
          const filtered = yield* kernel.invoke(usageReport, query('model', group.key ?? undefined))
          assert.deepStrictEqual(filtered.groups, [group])
        }

        const cost = (model: string) =>
          kernel.invoke(usageReport, query('provider', model)).pipe(Effect.map(report => report.groups.map(group => [group.key, group.costMicros])))
        assert.deepStrictEqual(yield* cost('opus'), [
          ['claude-code', 3],
          ['copilot', 4],
        ])
        assert.deepStrictEqual(yield* cost('claude-code/opus'), [['claude-code', 2]])
        assert.deepStrictEqual(yield* cost('copilot/opus'), [['copilot', 4]])
        assert.deepStrictEqual(yield* cost('nothing'), [])
      }).pipe(Effect.provide(store)),
    )
  }
})
