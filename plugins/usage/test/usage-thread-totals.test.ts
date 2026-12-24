import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { UsageStore } from '../src/usage-store.ts'

const sqlite = SqliteClient.layer({ filename: ':memory:' })

/** `count` calls from id `first` on, over three threads and none, each with its own figures. */
const record = (first: number, count: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    sql => sql`WITH RECURSIVE n(i) AS (SELECT ${first} UNION ALL SELECT i + 1 FROM n WHERE i < ${first + count - 1})
      INSERT INTO usage_entries (id, provider, model, participant, thread, input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens,
        model_calls, cost_micros, measured, at)
      SELECT i, 'anthropic', 'opus', 'agent:a', CASE i % 4 WHEN 3 THEN NULL ELSE 'th-' || CAST(i % 4 AS INTEGER) END, i, i % 7, i % 11, i % 5, i % 3, 1 + i % 2, i % 13,
        i % 2, i FROM n`,
  )

/** Corrects, moves and removes calls on both sides of the fill's position, the way an import, an archive or a person would. */
const change = (ids: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const some = sql.literal(ids)
    yield* sql`UPDATE usage_entries SET input_tokens = input_tokens + 1000, measured = 1 - measured WHERE id IN (${some}) AND id % 3 = 0`
    yield* sql`UPDATE usage_entries SET thread = 'th-moved' WHERE id IN (${some}) AND id % 3 = 1`
    yield* sql`UPDATE usage_entries SET thread = NULL WHERE id IN (${some}) AND id % 5 = 1`
    yield* sql`DELETE FROM usage_entries WHERE id IN (${some}) AND id % 3 = 2`
  })

const kept = Effect.flatMap(
  SqlClient.SqlClient,
  sql => sql`SELECT thread, calls, model_calls, input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens, cost_micros, estimated_calls
    FROM usage_thread_totals ORDER BY thread`,
)
const summed = Effect.flatMap(
  SqlClient.SqlClient,
  sql => sql`SELECT thread, COUNT(*) AS calls, SUM(model_calls) AS model_calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(cached_tokens) AS cached_tokens, SUM(cache_write_tokens) AS cache_write_tokens, SUM(reasoning_tokens) AS reasoning_tokens,
      SUM(cost_micros) AS cost_micros, SUM(1 - measured) AS estimated_calls
    FROM usage_entries WHERE thread IS NOT NULL GROUP BY thread ORDER BY thread`,
)
const assertEqualSums = Effect.gen(function* () {
  const expected = yield* summed
  assert.isAbove(expected.length, 0)
  assert.deepStrictEqual(yield* kept, expected)
})

/** The database as it was before the totals: the calls, and neither the table nor its triggers. */
const withoutTotals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* Effect.scoped(Layer.build(Layer.fresh(sqlUsageStore)))
  for (const name of ['added', 'removed', 'changed']) yield* sql`DROP TRIGGER ${sql(`usage_thread_totals_${name}`)}`
  yield* sql`DROP TABLE usage_thread_totals`
  yield* sql`DELETE FROM _migrations WHERE id IN ('017_usage_thread_totals', '018_usage_thread_totals_filled')`
})

/** A start that fills the totals, held in the pause after its first 2,000 calls. */
const pausedAfterFirstBatch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const filling = yield* Effect.forkChild(Effect.scoped(Layer.build(Layer.fresh(sqlUsageStore))))
  const through = sql<{ readonly last_rowid: number }>`SELECT last_rowid FROM _migration_cursors WHERE id = '017_usage_thread_totals'`
  while ((yield* through)[0]?.last_rowid !== 2000) yield* Effect.yieldNow

  return filling
})

describe('the kept sums of each thread', () => {
  it.effect('equal its stored calls after calls are recorded, corrected, moved, removed and restored', () =>
    Effect.gen(function* () {
      const store = yield* UsageStore
      const sql = yield* SqlClient.SqlClient
      yield* record(1, 60)
      yield* assertEqualSums
      yield* change('3, 4, 5, 6, 7, 8, 9, 10, 11')
      yield* assertEqualSums
      // A restore writes archived calls back under their own ids, and skips one that is still there.
      yield* sql`INSERT OR IGNORE INTO usage_entries (id, provider, model, participant, thread, input_tokens, output_tokens, cached_tokens, cost_micros, measured, at)
        VALUES (5, 'p', 'm', 'a', 'th-1', 7, 7, 7, 7, 1, 5), (12, 'p', 'm', 'a', 'th-0', 7, 7, 7, 7, 1, 12), (900, 'p', 'm', 'a', 'th-new', 7, 7, 7, 7, 0, 9)`
      yield* assertEqualSums
      const whole = yield* store.report({ groupBy: 'thread', thread: 'th-1' })
      const fromCalls = yield* store.report({ groupBy: 'thread', thread: 'th-1', from: 0 })
      assert.deepStrictEqual(whole, fromCalls)
      yield* sql`DELETE FROM usage_entries WHERE thread = 'th-1'`
      assert.deepStrictEqual(yield* store.report({ groupBy: 'thread', thread: 'th-1' }), { groups: [] })
    }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, sqlite))),
  )

  // The pause between two batches is where another process writes: the test clock holds the fill there.
  it.effect('count each call once when calls change between two batches of the first fill', () =>
    Effect.gen(function* () {
      yield* withoutTotals
      yield* record(1, 4500)
      const filling = yield* pausedAfterFirstBatch
      yield* change('10, 11, 12, 13, 14, 15, 16, 1999, 2000, 2001, 2002, 2003, 4498, 4499, 4500')
      yield* record(4501, 40)
      while (filling.pollUnsafe() === undefined) yield* TestClock.adjust('1 second')
      yield* Fiber.join(filling)
      yield* assertEqualSums
      yield* record(5000, 8)
      yield* change('1, 2, 4540, 5001, 5002, 5003')
      yield* assertEqualSums
    }).pipe(Effect.provide(sqlite)),
  )

  it.effect('count each call once when the server stops halfway through the first fill and starts again', () =>
    Effect.gen(function* () {
      yield* withoutTotals
      yield* record(1, 4500)
      yield* Fiber.interrupt(yield* pausedAfterFirstBatch)
      // The server being replaced still writes while nothing fills.
      yield* change('10, 11, 12, 13, 14, 15, 1999, 2000, 2001, 2002, 2003, 4500')
      yield* record(4501, 40)
      const again = yield* Effect.forkChild(Effect.scoped(Layer.build(Layer.fresh(sqlUsageStore))))
      while (again.pollUnsafe() === undefined) yield* TestClock.adjust('1 second')
      yield* Fiber.join(again)
      yield* assertEqualSums
    }).pipe(Effect.provide(sqlite)),
  )
})
