import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { backupPlugin } from '@notrecode/backup'
import { installationBackup } from '@notrecode/backup/contracts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { Clock, Effect, Fiber, FileSystem, Layer, Logger, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { archiveUsage, pruneArchivedUsage, restoreUsage } from '../src/usage-archive.ts'
import { usagePutBack } from '../src/usage-contracts.ts'
import { makeUsagePlugin } from '../src/usage-plugin.ts'
import { UsageHours } from '../src/usage-hours.ts'
import { UsageRefill } from '../src/usage-refill.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { UsageStore } from '../src/usage-store.ts'

const now = Date.UTC(2026, 11, 20, 12)
const days = ['2026-10-05', '2026-10-06', '2026-10-07']

/** 300 calls a day, more than one step reads: three threads and none, two accounts and none, each with its own figures. */
const record = Effect.flatMap(
  SqlClient.SqlClient,
  sql => sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 899)
    INSERT INTO usage_entries (provider, model, participant, thread, account, project, purpose, input_tokens, output_tokens, cached_tokens, cache_write_tokens,
      reasoning_tokens, model_calls, cost_micros, measured, duration_ms, ttft_ms, cache_misses, at)
    SELECT 'anthropic', CASE i % 5 WHEN 0 THEN 'haiku' ELSE 'opus' END, 'agent:' || CAST(i % 2 AS INTEGER), CASE i % 4 WHEN 3 THEN NULL ELSE 'th-' || CAST(i % 4 AS INTEGER) END,
      CASE i % 3 WHEN 2 THEN NULL ELSE 'account-' || CAST(i % 3 AS INTEGER) END, CASE i % 7 WHEN 0 THEN NULL ELSE '/a' END, CASE i % 9 WHEN 0 THEN NULL ELSE 'agent' END,
      i, i % 7, i % 11, i % 5, i % 3, 1 + i % 2, i % 13, i % 2, CASE i % 6 WHEN 0 THEN NULL ELSE 100 + i END, CASE i % 6 WHEN 0 THEN NULL ELSE i END,
      CASE i % 8 WHEN 0 THEN '{"newText":3,"compaction":1,"unclassified":2}' ELSE NULL END, ${Date.parse(days[0] ?? '')} + i * 288000 FROM n`,
)

const hours = Effect.flatMap(
  SqlClient.SqlClient,
  sql => sql`SELECT * FROM usage_hours ORDER BY at, provider, model, participant, thread, account, project, purpose`,
)
const unnamed = Effect.flatMap(
  SqlClient.SqlClient,
  sql => sql`SELECT hour, model, account, calls, cost_micros FROM usage_hourly ORDER BY hour, model, account, project, purpose`,
)

/** The sums as the version before wrote them, by hour, or all at midnight as the oldest ones are. */
const asBefore = (hour: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO usage_hourly SELECT strftime(${hour}, at / 1000, 'unixepoch'), provider, model, COALESCE(account, ''), COALESCE(project, ''),
        COALESCE(purpose, 'other'), outcome, COALESCE(source, ''), SUM(calls), SUM(model_calls), SUM(input_tokens), SUM(output_tokens), SUM(cached_tokens),
        SUM(cache_write_tokens), SUM(reasoning_tokens), SUM(cost_micros), SUM(estimated_calls), SUM(timed_calls), SUM(duration_ms), 0, SUM(ttft_calls), SUM(ttft_ms), 0
      FROM usage_hours GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`
    yield* sql`DELETE FROM usage_hours`
  })

/** Three archived days with the old sums only, and what their sums were with threads. */
const oldHome = Effect.fnUntraced(function* (options: { readonly directory: string; readonly hour?: string }) {
  yield* record
  yield* archiveUsage({ olderThanDays: 30, now, directory: options.directory })
  yield* pruneArchivedUsage({ directory: options.directory })
  const named = yield* hours
  yield* asBefore(options.hour ?? '%Y-%m-%dT%H:00')

  return named
})

const database = Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: ':memory:' }))
const directory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'archive', 'usage')
})
const daysOf = (progress: Effect.Success<ReturnType<typeof UsageRefill.run>>) => ({ filled: progress.filled, left: progress.left.map(({ day }) => day) })
const refill = (into: string) => Effect.map(UsageRefill.run({ directory: into, pause: 0 }), daysOf)

/** What was logged by the filling, in place of printing it. */
const logged = () => {
  const lines: Array<string> = []
  const logger = Logger.make<unknown, void>(({ message }) => {
    const text = [message].flat().join(' ')
    if (text.startsWith('usage archive: ')) lines.push(text)
  })

  return { lines, layer: Logger.layer([logger], { mergeWithExisting: false }) }
}
const newestFirst = days.toReversed()

/** Every column of every stored sum, in the four places a filling and its way back touch. */
const everySum = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  return {
    old: yield* sql`SELECT * FROM usage_hourly ORDER BY hour, provider, model, account, project, purpose, outcome, source`,
    hours: yield* sql`SELECT * FROM usage_hours ORDER BY at, provider, model, participant, thread, account, project, purpose, calls`,
    threads: yield* sql`SELECT * FROM usage_thread_sums WHERE calls > 0 ORDER BY thread`,
    kept: yield* sql`SELECT (SELECT COUNT(*) FROM usage_replaced_hourly) + (SELECT COUNT(*) FROM usage_replaced_hours) AS "rows"`,
  }
})

/** The old sums with the longest times they once held, and a late call of the second day that has a thread already. */
const withMore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`UPDATE usage_hourly SET duration_max_ms = 900 + calls, ttft_max_ms = 70 + calls`
  yield* sql`INSERT INTO usage_entries (id, provider, model, participant, thread, input_tokens, output_tokens, cached_tokens, cost_micros, measured, duration_ms, ttft_ms, output_ms, cache_misses, at)
    VALUES (10000, 'anthropic', 'opus', 'agent:0', 'late', 40, 9, 3, 5, 1, 800, 100, 650, '{"expired":37}', ${Date.parse('2026-10-06T07:30:00Z')})`
})

describe('the days archived without their threads', () => {
  for (const [title, hour] of [
    ['get every sum back from the archive when their old sums are by hour, and once is enough', '%Y-%m-%dT%H:00'],
    ['get every sum back from the archive when their old sums are at midnight, and once is enough', '%Y-%m-%dT00:00'],
  ] as const)
    it.effect(title, () =>
      Effect.gen(function* () {
        const into = yield* directory
        const named = yield* oldHome({ directory: into, hour })
        assert.isAbove(named.length, 0)
        assert.deepStrictEqual(yield* refill(into), { filled: newestFirst, left: [] })
        assert.deepStrictEqual(yield* hours, named)
        assert.deepStrictEqual(yield* unnamed, [])
        const store = yield* UsageStore
        const report = yield* store.report({ groupBy: 'thread' })
        assert.isUndefined(report.uncountedBefore)
        assert.deepStrictEqual(yield* refill(into), { filled: [], left: [] })
        assert.deepStrictEqual(yield* hours, named)
      }).pipe(Effect.provide([database, NodeServices.layer])),
    )

  it.effect('keep the name an account goes by today', () =>
    Effect.gen(function* () {
      const into = yield* directory
      const named = yield* oldHome({ directory: into })
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE usage_hourly SET account = 'renamed' WHERE account = 'account-1'`
      assert.deepStrictEqual(yield* refill(into), { filled: newestFirst, left: [] })
      assert.deepStrictEqual(
        yield* hours,
        named.map(row => (row['account'] === 'account-1' ? { ...row, account: 'renamed' } : row)),
      )
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('keep their old sums when the archive adds up to something else or cannot be read, and a later start goes on with them', () =>
    Effect.gen(function* () {
      const into = yield* directory
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const sql = yield* SqlClient.SqlClient
      yield* oldHome({ directory: into })
      yield* sql`UPDATE usage_hourly SET cost_micros = cost_micros + 1 WHERE hour = '2026-10-06T05:00' AND model = 'haiku'`
      const [segment] = yield* sql<{ readonly file: string }>`SELECT file FROM usage_archive_segments WHERE day = '2026-10-05'`
      const damaged = path.join(into, segment?.file ?? '')
      const whole = yield* fs.readFile(damaged)
      yield* fs.writeFileString(damaged, 'damaged')
      const before = yield* unnamed
      assert.deepStrictEqual(yield* refill(into), { filled: ['2026-10-07'], left: ['2026-10-06', '2026-10-05'] })
      assert.deepStrictEqual(
        yield* unnamed,
        before.filter(row => !String(row['hour']).startsWith('2026-10-07')),
      )
      assert.lengthOf(yield* sql`SELECT 1 FROM usage_hours WHERE at < ${Date.parse('2026-10-07')}`, 0)
      yield* fs.writeFile(damaged, whole)
      assert.deepStrictEqual(yield* refill(into), { filled: ['2026-10-05'], left: ['2026-10-06'] })
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('keep their old sums when one account has other calls, tokens or cost than its archive, and are named', () =>
    Effect.gen(function* () {
      const into = yield* directory
      const sql = yield* SqlClient.SqlClient
      yield* oldHome({ directory: into })
      yield* sql`UPDATE usage_hourly SET calls = calls + 1 WHERE hour = '2026-10-05T05:00' AND model = 'haiku'`
      yield* sql`UPDATE usage_hourly SET output_tokens = output_tokens + 1 WHERE hour = '2026-10-06T05:00' AND model = 'haiku'`
      yield* sql`UPDATE usage_hourly SET cost_micros = cost_micros + 1 WHERE hour = '2026-10-07T05:00' AND model = 'haiku'`
      const before = yield* everySum
      assert.deepStrictEqual(
        (yield* UsageRefill.run({ directory: into, pause: 0 })).left,
        newestFirst.map(day => ({ day, reason: 'its archive adds up to something else' })),
      )
      assert.deepStrictEqual(yield* everySum, before)
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('count once when a person restores their month in the middle of the filling', () =>
    Effect.gen(function* () {
      const into = yield* directory
      const named = yield* oldHome({ directory: into })
      const filling = yield* Effect.forkChild(UsageRefill.run({ directory: into, pause: '1 second' }))
      while ((yield* hours).length === 0) yield* TestClock.adjust('1 second')
      assert.isAbove((yield* unnamed).length, 0)
      assert.strictEqual((yield* restoreUsage({ month: '2026-10', directory: into })).restored, 900)
      while (filling.pollUnsafe() === undefined) yield* TestClock.adjust('1 second')
      assert.deepStrictEqual(daysOf(yield* Fiber.join(filling)), { filled: ['2026-10-07'], left: [] })
      assert.deepStrictEqual(yield* hours, named)
      assert.deepStrictEqual(yield* unnamed, [])
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('keep their old sums when those change between the comparison and the replacing', () =>
    Effect.gen(function* () {
      const into = yield* directory
      yield* oldHome({ directory: into })
      const sql = yield* SqlClient.SqlClient
      const old = yield* unnamed
      const filling = yield* Effect.forkChild(UsageRefill.run({ directory: into, pause: '1 second' }))
      // A name that changes at every pause: the comparison accepts any one of them, the replacing notices the next.
      while (filling.pollUnsafe() === undefined) {
        yield* sql`UPDATE usage_hourly SET account = account || '+' WHERE account != ''`
        yield* TestClock.adjust('1 second')
      }
      const { filled, left } = yield* Fiber.join(filling)
      assert.deepStrictEqual(filled, [])
      assert.deepStrictEqual(
        left.map(({ reason }) => reason),
        left.map(() => 'it changed while it was compared, the next start tries it again'),
      )
      assert.lengthOf(left, 3)
      assert.lengthOf(yield* unnamed, old.length)
      assert.deepStrictEqual(yield* hours, [])
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('are left alone by default and with the daily pass off, and for the first five minutes after a start', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* Effect.gen(function* () {
        const named = yield* oldHome({ directory: path.join(root, 'archive', 'usage') })
        yield* TestClock.setTime(now)
        const before = yield* unnamed
        for (const options of [{}, { archiveDaily: false, archiveRefill: true }])
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* makeKernel([makeUsagePlugin(options)])
              yield* TestClock.adjust('2 days')
              assert.deepStrictEqual(yield* unnamed, before)
              assert.deepStrictEqual(yield* hours, [])
            }),
          )
        yield* makeKernel([makeUsagePlugin({ archiveRefill: true })])
        yield* TestClock.adjust('299 seconds')
        assert.deepStrictEqual(yield* unnamed, before)
        while ((yield* unnamed).length > 0) yield* TestClock.adjust('1 second')
        assert.deepStrictEqual(yield* hours, named)
      }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: path.join(root, 'notre.db') }))))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('wait until every hour of the calls still stored is added up', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* oldHome({ directory: path.join(root, 'archive', 'usage') })
        yield* TestClock.setTime(now)
        const before = yield* unnamed
        // A home from before the sums: a call in each of the last 200 hours, none of them added up.
        yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
          INSERT INTO usage_entries (provider, model, participant, input_tokens, output_tokens, cached_tokens, cost_micros, measured, at)
          SELECT 'anthropic', 'opus', 'agent:0', 1, 1, 0, 1, 1, ${now} - i * 3600000 FROM n`
        yield* sql`INSERT INTO usage_hours_fill (hour) SELECT DISTINCT at / 3600000 FROM usage_hours`
        yield* sql`DELETE FROM usage_hours`
        yield* makeKernel([makeUsagePlugin({ archiveRefill: true })])
        yield* TestClock.adjust('5 minutes')
        while ((yield* UsageHours.left) > 0) {
          assert.deepStrictEqual(yield* unnamed, before)
          yield* TestClock.adjust('25 millis')
        }
        while ((yield* unnamed).length > 0) yield* TestClock.adjust('1 second')
        assert.deepStrictEqual(yield* sql`SELECT SUM(calls) AS calls FROM usage_hours`, [{ calls: 1100 }])
      }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: path.join(root, 'notre.db') }))))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('wait while the server has other work, and go on when it is quiet again', () =>
    Effect.gen(function* () {
      const into = yield* directory
      const named = yield* oldHome({ directory: into })
      const { lines, layer } = logged()
      let busy = true
      let late = 0
      // Each look at a busy server's clock finds it 30 ms further than the pause asked for.
      const clock = yield* Clock.Clock
      const held: Clock.Clock = Object.create(clock, {
        currentTimeMillis: { value: Effect.map(clock.currentTimeMillis, at => at + (late += busy ? 30 : 0)) },
      })
      const filling = yield* Effect.forkChild(
        UsageRefill.run({ directory: into, pause: '1 second' }).pipe(Effect.provideService(Clock.Clock, held), Effect.provide(layer)),
      )
      yield* TestClock.adjust('10 minutes')
      assert.deepStrictEqual(yield* hours, [])
      busy = false
      while ((yield* hours).length === 0) yield* TestClock.adjust('1 second')
      busy = true
      const first = yield* hours
      yield* TestClock.adjust('10 minutes')
      assert.deepStrictEqual(yield* hours, first)
      busy = false
      while (filling.pollUnsafe() === undefined) yield* TestClock.adjust('1 second')
      const progress = yield* Fiber.join(filling)
      assert.deepStrictEqual(daysOf(progress), { filled: newestFirst, left: [] })
      assert.strictEqual(progress.longestWaitMs, 30)
      assert.deepStrictEqual(yield* hours, named)
      assert.lengthOf(lines, 1)
      assert.include(lines[0], '3 old day(s) count by thread and participant again; none keeps its old sums; longest hold')
      assert.include(lines[0], "longest wait for the server's other work 30 ms")
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('stop after whole days when a person turns the filling off, and go on once it is on again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const { lines, layer } = logged()
      yield* Effect.gen(function* () {
        const named = yield* oldHome({ directory: path.join(root, 'archive', 'usage') })
        yield* TestClock.setTime(now)
        const kernel = yield* makeKernel([makeUsagePlugin({ archiveRefill: true })])
        yield* TestClock.adjust('5 minutes')
        while ((yield* hours).length === 0) yield* TestClock.adjust('25 millis')
        yield* kernel.reload([makeUsagePlugin({ archiveRefill: false })])
        const [some, rest] = [yield* hours, yield* unnamed]
        yield* TestClock.adjust('2 hours')
        assert.isAbove(rest.length, 0)
        assert.deepStrictEqual([yield* hours, yield* unnamed], [some, rest])
        const filledDays = new Set(some.map(row => new Date(Number(row['at'])).toISOString().slice(0, 10)))
        const ended = lines.filter(line => line.includes('longest hold'))
        assert.lengthOf(ended, 1)
        assert.include(ended[0], `${filledDays.size} old day(s) count by thread and participant again`)
        yield* kernel.reload([makeUsagePlugin({ archiveRefill: true })])
        while ((yield* unnamed).length > 0) yield* TestClock.adjust('1 second')
        assert.deepStrictEqual(yield* hours, named)
      }).pipe(Effect.provide([Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: path.join(root, 'notre.db') })), layer]))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('get exactly their old rows back, day by day or a whole month, and are not filled again', () =>
    Effect.gen(function* () {
      const into = yield* directory
      const sql = yield* SqlClient.SqlClient
      yield* oldHome({ directory: into })
      yield* withMore
      yield* archiveUsage({ olderThanDays: 30, now, directory: into })
      yield* pruneArchivedUsage({ directory: into })
      // What an hour and its thread hold when they were added up before `output_ms`: nothing makes these two again.
      yield* sql`UPDATE usage_hours SET decode_ms = 700, decode_tokens = 9`
      yield* sql`UPDATE usage_thread_sums SET decode_ms = 700, decode_tokens = 9 WHERE thread = 'late'`
      const before = yield* everySum
      assert.isAbove(before.old.length, 0)
      assert.lengthOf(before.hours, 1)
      assert.include(before.hours[0], { decode_ms: 700, decode_tokens: 9, output_ms: 650, timed_output_tokens: 9, missed_expired: 37 })
      assert.deepStrictEqual(yield* refill(into), { filled: newestFirst, left: [] })
      const filled = yield* everySum
      assert.deepStrictEqual(filled.old, [])
      assert.deepStrictEqual(filled.kept, [{ rows: before.old.length + before.hours.length }])

      assert.deepStrictEqual(yield* UsageRefill.putBack('2026-10-06'), { days: ['2026-10-06'], left: [] })
      const one = yield* everySum
      assert.deepStrictEqual(
        one.old,
        before.old.filter(row => String(row['hour']).startsWith('2026-10-06')),
      )
      assert.deepStrictEqual(
        one.hours.filter(row => new Date(Number(row['at'])).toISOString().startsWith('2026-10-06')),
        before.hours,
      )
      assert.deepStrictEqual(yield* UsageRefill.putBack('2026-10'), { days: ['2026-10-05', '2026-10-07'], left: [] })
      assert.deepStrictEqual(yield* everySum, before)
      assert.deepStrictEqual(yield* refill(into), { filled: [], left: [] })
      assert.deepStrictEqual(yield* UsageRefill.putBack('2026-10'), { days: [], left: [] })
      assert.deepStrictEqual(yield* everySum, before)
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('stay as they are when they count other calls by now', () =>
    Effect.gen(function* () {
      const into = yield* directory
      const sql = yield* SqlClient.SqlClient
      yield* oldHome({ directory: into })
      yield* refill(into)
      yield* withMore
      const late = { day: '2026-10-06', reason: 'it counts calls that were added since' }
      const filled = yield* everySum
      assert.deepStrictEqual(yield* UsageRefill.putBack('2026-10-06'), { days: [], left: [late] })
      assert.deepStrictEqual(yield* everySum, filled)
      yield* restoreUsage({ month: '2026-10', directory: into })
      const restored = yield* everySum
      assert.deepStrictEqual(
        (yield* UsageRefill.putBack('2026-10')).left.map(({ reason }) => reason),
        days.map(() => 'its calls were restored since, and count it now'),
      )
      assert.deepStrictEqual(yield* everySum, restored)
      assert.deepStrictEqual(yield* sql`SELECT SUM(calls) AS calls FROM usage_hours`, [{ calls: 901 }])
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('are put back by a command that says what to try when there is nothing to put back', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* Effect.gen(function* () {
        const into = path.join(root, 'archive', 'usage')
        yield* oldHome({ directory: into })
        const before = yield* everySum
        const kernel = yield* makeKernel([makeUsagePlugin({ archiveDaily: false })])
        const putBack = (named: string) => kernel.invoke(usagePutBack, { days: named }).pipe(withInvocation(human('local')))
        const nothing = yield* Effect.flip(putBack('2026-10'))
        assert.include(nothing, { message: 'no day of 2026-10 has old sums to restore' })
        yield* refill(into)
        assert.deepStrictEqual(yield* putBack('2026-10'), { days, left: [] })
        assert.deepStrictEqual(yield* everySum, before)
      }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: path.join(root, 'notre.db') }))))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'wait for a backup that something else made, and never start one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped()
        const dataDir = path.join(home, 'data')
        const sqlite = path.join(dataDir, 'notrecode.sqlite')
        yield* fs.makeDirectory(dataDir, { recursive: true })
        const { lines, layer } = logged()
        yield* Effect.gen(function* () {
          const named = yield* oldHome({ directory: path.join(dataDir, 'archive', 'usage') })
          yield* TestClock.setTime(now)
          const before = yield* unnamed
          const kernel = yield* makeKernel([
            makeUsagePlugin({ archiveRefill: true, requireBackup: true }),
            backupPlugin({ home, dataDir, sqlite, expose: false }),
          ])
          while (!lines.some(line => line.includes('wait for a backup'))) yield* TestClock.adjust('1 minute')
          yield* TestClock.adjust('30 minutes')
          assert.deepStrictEqual(yield* unnamed, before)
          assert.isFalse(yield* fs.exists(path.join(home, 'backups')))
          yield* kernel.invoke(installationBackup, {}).pipe(withInvocation(human('local')))
          while ((yield* unnamed).length > 0) yield* TestClock.adjust('1 minute')
          assert.deepStrictEqual(yield* hours, named)
          assert.isFalse(yield* fs.exists(path.join(home, 'backups', 'gate')))
        }).pipe(Effect.provide([Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: sqlite })), layer]))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A real backup: a VACUUM INTO, a tar.gz written and read back.
    30_000,
  )
})
