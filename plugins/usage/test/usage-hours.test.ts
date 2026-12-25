import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { UsageDashboards } from '../src/usage-dashboard.ts'
import { UsageHours } from '../src/usage-hours.ts'
import { prunableUsageSegments } from '../src/usage-archive.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { UsageStore } from '../src/usage-store.ts'

const sqlite = SqliteClient.layer({ filename: ':memory:' })

/** Six calls an hour from id `first` on, over three threads and none, two accounts and none, each with its own figures. */
const record = (first: number, count: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    sql => sql`WITH RECURSIVE n(i) AS (SELECT ${first} UNION ALL SELECT i + 1 FROM n WHERE i < ${first + count - 1})
      INSERT OR IGNORE INTO usage_entries (id, provider, model, participant, thread, account, input_tokens, output_tokens, cached_tokens, cache_write_tokens,
        reasoning_tokens, model_calls, cost_micros, measured, duration_ms, ttft_ms, cache_misses, at)
      SELECT i, 'anthropic', CASE i % 5 WHEN 0 THEN 'haiku' ELSE 'opus' END, 'agent:a', CASE i % 4 WHEN 3 THEN NULL ELSE 'th-' || CAST(i % 4 AS INTEGER) END,
        CASE i % 3 WHEN 2 THEN NULL ELSE 'account-' || CAST(i % 3 AS INTEGER) END, i, i % 7, i % 11, i % 5, i % 3, 1 + i % 2, i % 13, i % 2,
        CASE i % 6 WHEN 0 THEN NULL ELSE 100 + i END, CASE i % 6 WHEN 0 THEN NULL WHEN 1 THEN NULL ELSE i END,
        CASE i % 8 WHEN 0 THEN '{"newText":3,"compaction":1,"expired":0,"rewritten":0,"firstCall":0,"switched":0,"unclassified":2}' ELSE NULL END, i * 600000 FROM n`,
  )

/** Both sides, written out here: the table's own amounts are what this test is about. */
const kept = Effect.flatMap(
  SqlClient.SqlClient,
  sql => sql`SELECT at, model, thread, account, calls, model_calls, input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens, cost_micros,
      estimated_calls, timed_calls, duration_ms, ttft_calls, ttft_ms, decode_ms, decode_tokens, missed_new_text, missed_compaction, missed_unclassified
    FROM usage_hours ORDER BY at, model, thread, account`,
)
const summed = Effect.flatMap(
  SqlClient.SqlClient,
  sql => sql`SELECT at / 3600000 * 3600000 AS at, model, thread, account, COUNT(*) AS calls, SUM(model_calls) AS model_calls, SUM(input_tokens) AS input_tokens,
      SUM(output_tokens) AS output_tokens, SUM(cached_tokens) AS cached_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
      SUM(reasoning_tokens) AS reasoning_tokens, SUM(cost_micros) AS cost_micros, SUM(1 - measured) AS estimated_calls, COUNT(duration_ms) AS timed_calls,
      COALESCE(SUM(duration_ms), 0) AS duration_ms, COUNT(ttft_ms) AS ttft_calls, COALESCE(SUM(ttft_ms), 0) AS ttft_ms,
      SUM(iif(duration_ms IS NULL OR output_tokens = 0, 0, MAX(duration_ms - COALESCE(ttft_ms, 0), 0))) AS decode_ms,
      SUM(iif(duration_ms IS NULL, 0, output_tokens)) AS decode_tokens, SUM(iif(cache_misses IS NULL, 0, 3)) AS missed_new_text,
      SUM(iif(cache_misses IS NULL, 0, 1)) AS missed_compaction, SUM(iif(cache_misses IS NULL, MAX(input_tokens - cached_tokens, 0), 2)) AS missed_unclassified
    FROM usage_entries GROUP BY 1, model, thread, account ORDER BY 1, model, thread, account`,
)
const assertEqualSums = Effect.gen(function* () {
  const expected = yield* summed
  assert.isAbove(expected.length, 0)
  assert.deepStrictEqual(yield* kept, expected)
})

/** The database as it was before: archived hours under their old name, and no sums of the calls still stored. */
const withoutSums = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* Effect.scoped(Layer.build(Layer.fresh(sqlUsageStore)))
  for (const name of ['usage_hours_counted', 'usage_hours_sealed']) yield* sql`DROP TRIGGER ${sql(name)}`
  for (const name of ['usage_hours_at', 'usage_hours_thread_at']) yield* sql`DROP INDEX ${sql(name)}`
  yield* sql`ALTER TABLE usage_hours RENAME TO usage_archived_hours`
  yield* sql`CREATE INDEX usage_archived_hours_at ON usage_archived_hours (at)`
  yield* sql`CREATE INDEX usage_archived_hours_thread ON usage_archived_hours (thread)`
  yield* sql`DELETE FROM _migrations WHERE id = '020_usage_hours'`
  yield* sql`DROP TABLE usage_hours_fill`
})

/** What a start does: it lists the hours, and adds none up. */
const start = Layer.build(Layer.fresh(sqlUsageStore))
const listed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ readonly hour: number; readonly counted: number }>`SELECT hour, counted FROM usage_hours_fill ORDER BY hour DESC`

  return rows
})
const minutes = 60_000

/** The build, held in the pause after its last step so far as soon as `until` holds of the hours still listed. */
const buildUntil = (until: (left: ReadonlyArray<{ readonly hour: number; readonly counted: number }>) => boolean) =>
  Effect.gen(function* () {
    const building = yield* Effect.forkChild(UsageHours.build({ pause: '25 millis' }))
    while (!until(yield* listed)) yield* TestClock.adjust('25 millis')
    assert.isUndefined(building.pollUnsafe(), 'the build is halfway')

    return building
  })
const finished = <A, E>(building: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    while (building.pollUnsafe() === undefined) yield* TestClock.adjust('1 second')
    yield* Fiber.join(building)
    assert.isEmpty(yield* listed)
  })

/** Every kind of question the sums answer, over whole and cut periods. */
const answers = Effect.gen(function* () {
  const store = yield* UsageStore
  const periods = [{}, { from: 90 * minutes, to: 700 * minutes }, { from: 120 * minutes, to: 600 * minutes }]
  const groups = ['model', 'account', 'participant', 'thread', 'hour', 'run'] as const
  const plan = UsageDashboards.plan({ from: 0, to: 24 * 60 * minutes, grain: 'hour' })

  return {
    reports: yield* Effect.forEach(periods, period => Effect.forEach(groups, groupBy => store.report({ groupBy, ...period }))),
    ofThread: yield* store.report({ groupBy: 'model', thread: 'th-1' }),
    timing: yield* store.timing({ thread: 'th-1' }),
    overview: UsageDashboards.fold(plan, yield* store.dashboard(plan)),
    requests: yield* store.requests({ limit: 7, offset: 30 }),
  }
})

describe('the kept sums of each hour', () => {
  it.effect('equal the stored calls as they are recorded, and a call written twice counts once', () =>
    Effect.gen(function* () {
      yield* record(1, 60)
      yield* assertEqualSums
      yield* record(50, 20)
      yield* assertEqualSums
    }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, sqlite))),
  )

  it.effect('follow an account that is renamed, and refuse any other change of a stored call', () =>
    Effect.gen(function* () {
      const store = yield* UsageStore
      const sql = yield* SqlClient.SqlClient
      yield* record(1, 60)
      for (const table of ['usage_entries', 'usage_hours']) yield* sql`UPDATE ${sql(table)} SET account = 'renamed' WHERE account = 'account-1'`
      yield* assertEqualSums
      const { groups } = yield* store.report({ groupBy: 'account' })
      assert.sameMembers(
        groups.map(group => group.key),
        ['renamed', 'account-0', null],
      )
      const failure = yield* Effect.flip(sql`UPDATE usage_entries SET input_tokens = 0 WHERE id = 1`)
      assert.include(String(failure.reason.cause), 'usage_hours')
      yield* assertEqualSums
    }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, sqlite))),
  )

  it.effect('are made after the start, and every answer is the same before, halfway and after', () =>
    Effect.gen(function* () {
      yield* withoutSums
      yield* record(1, 90)
      const context = yield* start
      const hours = (yield* listed).length
      assert.strictEqual(hours, 16)
      assert.isEmpty(yield* kept)
      const before = yield* Effect.provide(answers, context)
      const building = yield* buildUntil(left => left.length === hours / 2)
      assert.isNotEmpty(yield* kept)
      assert.deepStrictEqual(yield* Effect.provide(answers, context), before)
      yield* finished(building)
      yield* assertEqualSums
      assert.deepStrictEqual(yield* Effect.provide(answers, context), before)
    }).pipe(Effect.scoped, Effect.provide(sqlite)),
  )

  // The pause between two steps is where calls are stored: the test clock holds the build there.
  it.effect('count each call once when calls are stored while the hours are being made', () =>
    Effect.gen(function* () {
      yield* withoutSums
      yield* record(1, 90)
      const context = yield* start
      const building = yield* buildUntil(left => left.length === 8)
      // One in an hour already made, one in an hour still listed, and hours the list never held.
      yield* Effect.flatMap(
        SqlClient.SqlClient,
        sql => sql`INSERT INTO usage_entries (id, provider, model, participant, input_tokens, output_tokens, cached_tokens, cost_micros, measured, at)
          VALUES (900, 'anthropic', 'opus', 'agent:a', 7, 7, 7, 7, 1, 50400001), (901, 'anthropic', 'opus', 'agent:a', 7, 7, 7, 7, 1, 3600001)`,
      )
      yield* record(91, 20)
      const { total } = yield* Effect.flatMap(UsageStore, store => store.requests({})).pipe(Effect.provide(context))
      assert.strictEqual(total, 112)
      yield* finished(building)
      yield* assertEqualSums
      yield* record(1000, 8)
      yield* assertEqualSums
    }).pipe(Effect.scoped, Effect.provide(sqlite)),
  )

  it.effect('count each call once when the server is killed inside a long hour and starts again', () =>
    Effect.gen(function* () {
      yield* withoutSums
      const sql = yield* SqlClient.SqlClient
      yield* record(1, 30)
      // More calls in one hour than two steps take.
      const more = (first: number, count: number) => sql`WITH RECURSIVE n(i) AS (SELECT ${first} UNION ALL SELECT i + 1 FROM n WHERE i < ${first + count - 1})
        INSERT INTO usage_entries (id, provider, model, participant, thread, input_tokens, output_tokens, cached_tokens, cost_micros, measured, at)
        SELECT i, 'anthropic', 'opus', 'agent:a', CASE i % 2 WHEN 0 THEN 'th-1' ELSE NULL END, i, 7, 7, 7, 1, 18000000 + i FROM n`
      yield* more(5000, 1200)
      const context = yield* start
      const before = yield* Effect.provide(answers, context)
      yield* Fiber.interrupt(yield* buildUntil(([newest]) => (newest?.counted ?? 0) > 0))
      assert.deepStrictEqual(yield* Effect.provide(answers, context), before)
      // Calls stored in that hour while nothing makes sums, then the next start.
      yield* more(7000, 40)
      yield* start
      assert.isAbove((yield* listed)[0]?.counted ?? 0, 0)
      yield* finished(yield* Effect.forkChild(UsageHours.build({ pause: '25 millis' })))
      yield* assertEqualSums
    }).pipe(Effect.scoped, Effect.provide(sqlite)),
  )

  it.effect('are made before the calls of an archived day are deleted', () =>
    Effect.gen(function* () {
      yield* withoutSums
      const sql = yield* SqlClient.SqlClient
      yield* record(1, 90)
      yield* sql`INSERT INTO usage_archive_segments (file, day, first_id, last_id, rows, sha256, bytes, archived_at) VALUES ('a', '1970-01-01', 1, 90, 90, '', 1, 1)`
      yield* start
      assert.isEmpty(yield* prunableUsageSegments())
      yield* finished(yield* Effect.forkChild(UsageHours.build({ pause: '25 millis' })))
      assert.lengthOf(yield* prunableUsageSegments(), 1)
      yield* assertEqualSums
    }).pipe(Effect.scoped, Effect.provide(sqlite)),
  )

  it.effect('keep the hours of a day whose calls are gone, and count an archived day that still has them all once', () =>
    Effect.gen(function* () {
      yield* withoutSums
      const sql = yield* SqlClient.SqlClient
      const zeros = [
        'model_calls',
        'input_tokens',
        'output_tokens',
        'cached_tokens',
        'cache_write_tokens',
        'reasoning_tokens',
        'cost_micros',
        'estimated_calls',
        'timed_calls',
        'duration_ms',
        'ttft_calls',
        'ttft_ms',
        'decode_ms',
        'decode_tokens',
        'missed_new_text',
        'missed_compaction',
        'missed_expired',
        'missed_rewritten',
        'missed_first_call',
        'missed_switched',
        'missed_unclassified',
      ]
      const hour = (at: number, calls: number) =>
        sql.unsafe(`INSERT INTO usage_archived_hours (at, provider, model, participant, thread, outcome, calls, ${zeros.join(', ')})
          VALUES (${at}, 'anthropic', 'opus', 'agent:a', 'th-1', 'succeeded', ${calls}, ${zeros.map(() => 0).join(', ')})`)
      const segment = (day: string, prunedAt: number | null, lastId: number, rows: number) => sql`INSERT INTO usage_archive_segments
        (file, day, first_id, last_id, rows, sha256, bytes, archived_at, pruned_at) VALUES (${day}, ${day}, 1, ${lastId}, ${rows}, '', 1, 1, ${prunedAt})`
      yield* record(200, 20)
      const second = 86_400_000
      yield* hour(0, 5)
      yield* hour(second, 99)
      yield* segment('1970-01-01', 1, 199, 5)
      yield* segment('1970-01-02', null, 219, 20)
      // The delete of this day was stopped: 30 calls were archived, and 20 of them are gone.
      yield* record(300, 10)
      yield* hour(2 * second, 30)
      yield* segment('1970-01-03', null, 309, 30)
      yield* start
      yield* finished(yield* Effect.forkChild(UsageHours.build({ pause: '25 millis' })))
      const days = yield* sql`SELECT at / 86400000 AS day, SUM(calls) AS calls FROM usage_hours GROUP BY 1 ORDER BY 1`
      assert.deepStrictEqual(days, [
        { day: 0, calls: 5 },
        { day: 1, calls: 20 },
        { day: 2, calls: 30 },
      ])
    }).pipe(Effect.scoped, Effect.provide(sqlite)),
  )
})
