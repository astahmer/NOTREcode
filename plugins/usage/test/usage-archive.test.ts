import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { Clock, Effect, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { readColdSegment, writeColdSegment } from '@notrecode/storage/cold-segments'
import { TestClock } from 'effect/testing'
import { archiveUsage, planUsageArchive, pruneArchivedUsage, restoreUsage } from '../src/usage-archive.ts'
import { UsageStore } from '../src/usage-store.ts'
import { usageArchive } from '../src/usage-contracts.ts'
import { makeUsagePlugin, usagePlugin } from '../src/usage-plugin.ts'
import { memoryUsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { backupPlugin } from '@notrecode/backup'

const now = Date.UTC(2026, 11, 20, 12)
const window = { olderThanDays: 30, now }

const insert = (call: {
  readonly at: number
  readonly model: string
  readonly cost: number
  readonly durationMs?: number
  readonly account?: string
  readonly misses?: string
}) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    sql => sql`INSERT INTO usage_entries (provider, model, participant, thread, input_tokens, output_tokens, cached_tokens, cost_micros, measured, at, account,
      outcome, duration_ms, cache_misses) VALUES ('anthropic', ${call.model}, 'agent:a', 'th-1', 10, 5, 2, ${call.cost}, 1, ${call.at}, ${call.account ?? null}, 'succeeded',
      ${call.durationMs ?? null}, ${call.misses ?? null})`,
  )

const rows = Effect.flatMap(SqlClient.SqlClient, sql => sql`SELECT id, model, at, cost_micros, duration_ms, account FROM usage_entries ORDER BY id`)
/** The kept sums of the days this window archives. */
const daily = Effect.flatMap(
  SqlClient.SqlClient,
  sql => sql`SELECT strftime('%Y-%m-%dT%H:00', at / 1000, 'unixepoch') AS hour, model, participant, thread, account, calls, cost_micros, input_tokens, timed_calls,
      duration_ms FROM usage_hours WHERE at < ${Date.UTC(2026, 10, 20)} ORDER BY at, model, rowid`,
)

const causes = '{"newText":3,"compaction":5,"expired":0,"rewritten":0,"firstCall":0,"switched":0,"unclassified":0}'
const seeded = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* insert({ at: Date.UTC(2026, 9, 5, 8), model: 'opus', cost: 100, durationMs: 400, misses: causes })
  yield* insert({ at: Date.UTC(2026, 9, 5, 9), model: 'opus', cost: 50, durationMs: 900 })
  yield* insert({ at: Date.UTC(2026, 9, 5, 10), model: 'haiku', cost: 3, account: 'claude-work' })
  yield* insert({ at: Date.UTC(2026, 10, 19, 23), model: 'opus', cost: 7 })
  yield* insert({ at: Date.UTC(2026, 10, 20, 1), model: 'opus', cost: 11 })
  yield* insert({ at: Date.UTC(2026, 11, 19), model: 'opus', cost: 13 })

  return { fs, directory: path.join(yield* fs.makeTempDirectoryScoped(), 'archive', 'usage') }
})

const database = Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: ':memory:' }))

describe('usage archive', () => {
  it.effect('a dry run lists the old days and writes nothing; the archive keeps every call, and the sums of its hours', () =>
    Effect.gen(function* () {
      const { fs, directory } = yield* seeded
      const before = yield* rows
      const plan = yield* planUsageArchive(window)
      assert.deepStrictEqual(plan, {
        cutoff: Date.UTC(2026, 10, 20),
        days: [
          { day: '2026-10-05', rows: 3 },
          { day: '2026-11-19', rows: 1 },
        ],
        rows: 4,
      })
      const sums = yield* daily
      assert.isFalse(yield* fs.exists(directory))

      const archived = yield* archiveUsage({ ...window, directory })
      assert.deepStrictEqual(
        archived.map(day => [day.day, day.rows, day.file.startsWith(`${day.day.slice(0, 7)}/${day.day}-`)]),
        [
          ['2026-10-05', 3, true],
          ['2026-11-19', 1, true],
        ],
      )
      const named = { participant: 'agent:a', thread: 'th-1' }
      const calm = { ...named, timed_calls: 0, duration_ms: 0 }
      assert.deepStrictEqual(yield* daily, sums)
      assert.deepStrictEqual(sums, [
        {
          hour: '2026-10-05T08:00',
          model: 'opus',
          ...named,
          account: null,
          calls: 1,
          cost_micros: 100,
          input_tokens: 10,
          timed_calls: 1,
          duration_ms: 400,
        },
        {
          hour: '2026-10-05T09:00',
          model: 'opus',
          ...named,
          account: null,
          calls: 1,
          cost_micros: 50,
          input_tokens: 10,
          timed_calls: 1,
          duration_ms: 900,
        },
        { hour: '2026-10-05T10:00', model: 'haiku', account: 'claude-work', calls: 1, cost_micros: 3, input_tokens: 10, ...calm },
        { hour: '2026-11-19T23:00', model: 'opus', account: null, calls: 1, cost_micros: 7, input_tokens: 10, ...calm },
      ])
      assert.deepStrictEqual(yield* rows, before)
      assert.deepStrictEqual(yield* archiveUsage({ ...window, directory }), [])
      assert.deepStrictEqual((yield* planUsageArchive(window)).days, [])

      yield* insert({ at: Date.UTC(2026, 9, 5, 9, 30), model: 'opus', cost: 1, durationMs: 1000 })
      assert.deepStrictEqual((yield* planUsageArchive(window)).days, [{ day: '2026-10-05', rows: 1 }])
      assert.deepStrictEqual(
        (yield* archiveUsage({ ...window, directory })).map(day => [day.day, day.rows]),
        [['2026-10-05', 1]],
      )
      assert.deepStrictEqual(
        (yield* daily).slice(1, 2).map(row => [row.hour, row.calls, row.cost_micros, row.duration_ms]),
        [['2026-10-05T09:00', 2, 51, 1900]],
      )
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('two passes at once archive and count each day once', () =>
    Effect.gen(function* () {
      const { directory } = yield* seeded
      const [left, right] = yield* Effect.all([archiveUsage({ ...window, directory }), archiveUsage({ ...window, directory })], { concurrency: 'unbounded' })
      assert.deepStrictEqual([...left, ...right].map(day => day.day).toSorted(), ['2026-10-05', '2026-11-19'])
      const archived = [...left, ...right].reduce((sum, day) => sum + day.rows, 0)
      assert.strictEqual(
        (yield* daily).reduce((sum, row) => sum + Number(row.calls), 0),
        archived,
      )
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('a restore puts a month back under the same ids, once, and refuses a segment that does not verify', () =>
    Effect.gen(function* () {
      const { fs, directory } = yield* seeded
      const sql = yield* SqlClient.SqlClient
      const before = yield* rows
      yield* archiveUsage({ ...window, directory })
      // What a later deletion step would do; this test owns its database.
      yield* sql`DELETE FROM usage_entries WHERE at < ${Date.UTC(2026, 10, 1)}`
      assert.lengthOf(yield* rows, 3)
      assert.deepStrictEqual(yield* restoreUsage({ month: '2026-10', directory }), { segments: 1, rows: 3, restored: 3 })
      assert.deepStrictEqual(yield* rows, before)
      assert.deepStrictEqual(yield* restoreUsage({ month: '2026-10', directory }), { segments: 1, rows: 3, restored: 0 })
      assert.deepStrictEqual(yield* restoreUsage({ month: '2026-09', directory }), { segments: 0, rows: 0, restored: 0 })

      yield* sql`DELETE FROM usage_entries WHERE at < ${Date.UTC(2026, 10, 1)}`
      const [month] = yield* fs.readDirectory(directory)
      const [file] = yield* fs.readDirectory(`${directory}/${month}`)
      yield* fs.writeFile(`${directory}/${month}/${file}`, new TextEncoder().encode('not zstd'))
      const failure = yield* Effect.flip(restoreUsage({ month: '2026-10', directory }))
      assert.strictEqual(failure._tag, 'ColdSegmentInvalid')
      assert.lengthOf(yield* rows, 3)
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('keeps what caused the cache misses, and restores a segment written before calls named one', () =>
    Effect.gen(function* () {
      const { directory } = yield* seeded
      const path = yield* Path.Path
      const sql = yield* SqlClient.SqlClient
      const october = Date.UTC(2026, 10, 1)
      const stored = sql`SELECT id, cache_misses FROM usage_entries WHERE at < ${october} ORDER BY id`
      yield* archiveUsage({ ...window, directory })
      yield* sql`DELETE FROM usage_entries WHERE at < ${october}`
      yield* restoreUsage({ month: '2026-10', directory })
      assert.deepStrictEqual(yield* stored, [
        { id: 1, cache_misses: causes },
        { id: 2, cache_misses: null },
        { id: 3, cache_misses: null },
      ])

      // The same rows as an older version wrote them: without the column.
      const [segment] = yield* sql<{
        file: string
        rows: number
        sha256: string
      }>`SELECT file, rows, sha256 FROM usage_archive_segments WHERE day = '2026-10-05'`
      if (segment === undefined) return assert.fail('no segment')
      const lines = yield* readColdSegment({ ...segment, file: path.join(directory, segment.file) })
      const older = yield* writeColdSegment({
        directory: path.join(directory, '2026-10'),
        name: 'older',
        lines: lines.map(line => line.replace(/,"cache_misses":(?:null|"(?:[^"\\]|\\.)*")/u, '')),
      })
      assert.notStrictEqual(older.sha256, segment.sha256)
      yield* sql`UPDATE usage_archive_segments SET file = ${path.relative(directory, older.file)}, sha256 = ${older.sha256} WHERE file = ${segment.file}`
      yield* sql`DELETE FROM usage_entries WHERE at < ${october}`
      assert.deepStrictEqual(yield* restoreUsage({ month: '2026-10', directory }), { segments: 1, rows: 3, restored: 3 })
      assert.deepStrictEqual(yield* stored, [
        { id: 1, cache_misses: null },
        { id: 2, cache_misses: null },
        { id: 3, cache_misses: null },
      ])
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )
})

describe('usage prune', () => {
  const report = (query: { readonly groupBy: 'model' | 'account' | 'provider' | 'hour'; readonly from?: number; readonly to?: number }) =>
    Effect.flatMap(UsageStore, store => Effect.map(store.report(query), read => read.groups))

  it.effect('deletes only archived calls, and reports keep their totals until a restore puts the calls back', () =>
    Effect.gen(function* () {
      const { directory } = yield* seeded
      const queries = [
        { groupBy: 'model' },
        { groupBy: 'account' },
        { groupBy: 'provider', from: Date.UTC(2026, 10, 1) },
        { groupBy: 'model', to: Date.UTC(2026, 9, 6) },
        { groupBy: 'hour' },
        { groupBy: 'model', from: Date.UTC(2026, 9, 5, 9), to: Date.UTC(2026, 9, 5, 10) },
      ] as const
      const before = yield* Effect.forEach(queries, report)
      yield* archiveUsage({ ...window, directory })
      assert.deepStrictEqual(yield* pruneArchivedUsage({ directory }), { segments: 2, deleted: 4 })
      assert.lengthOf(yield* rows, 2)
      assert.deepStrictEqual(yield* Effect.forEach(queries, report), before)

      yield* restoreUsage({ month: '2026-10', directory })
      assert.lengthOf(yield* rows, 5)
      assert.deepStrictEqual(yield* Effect.forEach(queries, report), before)
      assert.deepStrictEqual(yield* pruneArchivedUsage({ directory }), { segments: 0, deleted: 0 })
      assert.lengthOf(yield* rows, 5)
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('deletes nothing when a segment does not verify', () =>
    Effect.gen(function* () {
      const { fs, directory } = yield* seeded
      yield* archiveUsage({ ...window, directory })
      const [month] = yield* fs.readDirectory(directory)
      const [file] = yield* fs.readDirectory(`${directory}/${month}`)
      yield* fs.writeFile(`${directory}/${month}/${file}`, new TextEncoder().encode('not zstd'))
      const failure = yield* Effect.flip(pruneArchivedUsage({ directory }))
      assert.strictEqual(failure._tag, 'ColdSegmentInvalid')
      assert.lengthOf(yield* rows, 6)
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )

  it.effect('an import takes no call before the last pruned day ends, so a re-import never counts one twice', () =>
    Effect.gen(function* () {
      const { directory } = yield* seeded
      const store = yield* UsageStore
      const call = (at: number) => ({
        sourceId: `s-${at}`,
        entry: {
          provider: 'anthropic',
          model: 'opus',
          participant: 'agent:a',
          account: null,
          project: null,
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costMicros: 1,
          measured: true,
          purpose: null,
          outcome: 'succeeded' as const,
          durationMs: null,
          ttftMs: null,
          reason: null,
          at,
        },
      })
      yield* archiveUsage({ ...window, directory })
      yield* pruneArchivedUsage({ directory })
      const entries = [call(Date.UTC(2026, 9, 5, 12)), call(Date.UTC(2026, 9, 20)), call(Date.UTC(2026, 11, 1))]
      assert.deepStrictEqual(yield* store.importEntries({ source: 'dsh', entries }), { imported: 1, skipped: 2 })
    }).pipe(Effect.provide([database, NodeServices.layer])),
  )
})

describe('usage.archive', () => {
  it.effect('only reports unless asked to apply, over 30 days unless configured otherwise', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const directory = path.join(root, 'archive', 'usage')
      yield* Effect.gen(function* () {
        yield* seeded
        yield* TestClock.setTime(now)
        const configured = yield* makeKernel([makeUsagePlugin({ archiveOlderThanDays: 3650 })])
        assert.deepInclude(yield* configured.invoke(usageArchive, {}).pipe(withInvocation(human('local'))), { olderThanDays: 3650, rows: 0 })
        const defaults = yield* makeKernel([usagePlugin])
        const dry = yield* defaults.invoke(usageArchive, {}).pipe(withInvocation(human('local')))
        assert.deepInclude(dry, { dryRun: true, olderThanDays: 30, rows: 4, deleted: 0, directory })
        assert.isFalse(yield* fs.exists(directory))

        const applied = yield* defaults.invoke(usageArchive, { apply: true }).pipe(withInvocation(human('local')))
        assert.deepInclude(applied, { dryRun: false, olderThanDays: 30, rows: 4, deleted: 4 })
        assert.lengthOf(yield* daily, 4)
        assert.lengthOf(yield* fs.readDirectory(directory), 2)
        assert.deepInclude(yield* defaults.invoke(usageArchive, {}).pipe(withInvocation(human('local'))), { dryRun: true, rows: 0 })
      }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: path.join(root, 'notre.db') }))))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('archives and prunes a minute after boot, then daily, unless the daily pass is off', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      // The pass runs on its own fiber and does real file IO, which TestClock cannot drive.
      const pause = (millis: number) =>
        // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the forked pass writes segments on real IO; the test has no other signal
        Effect.promise(() => new Promise(done => setTimeout(done, millis)))
      const settled = (count: number) =>
        Effect.gen(function* () {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- polls the forked pass
          for (let attempt = 0; attempt < 250 && (yield* rows).length !== count; attempt++) yield* pause(40)

          return (yield* rows).length
        })
      // A pass that should not run: wait as long as one takes, then count.
      const unchanged = Effect.andThen(
        pause(500),
        Effect.map(rows, all => all.length),
      )
      yield* Effect.gen(function* () {
        yield* seeded
        yield* TestClock.setTime(now)
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* makeKernel([makeUsagePlugin({ archiveDaily: false })])
            yield* TestClock.adjust('2 days')
            assert.strictEqual(yield* unchanged, 6)
          }),
        )
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* makeKernel([usagePlugin])
            // Two days on, the 30-day cutoff is 2026-11-22: only the 2026-12-19 call stays.
            yield* TestClock.adjust('59 seconds')
            assert.strictEqual(yield* unchanged, 6)
            yield* TestClock.adjust('1 second')
            assert.strictEqual(yield* settled(1), 1)
            yield* insert({ at: now - 40 * 86_400_000, model: 'opus', cost: 1 })
            yield* TestClock.adjust('1 day')
            assert.strictEqual(yield* settled(1), 1)
          }),
        )
      }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: path.join(root, 'notre.db') }))))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'deletes calls only behind a verified backup younger than a day, taking one when none is',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped()
        const sqlite = path.join(home, 'data', 'notrecode.sqlite')
        yield* fs.makeDirectory(path.dirname(sqlite), { recursive: true })
        const gated = makeUsagePlugin({ archiveDaily: false, requireBackup: true })
        const backups = Effect.map(fs.readDirectory(path.join(home, 'backups', 'gate')).pipe(Effect.orElseSucceed(() => [])), names =>
          names.filter(name => name.endsWith('.tar.gz')),
        )
        yield* Effect.gen(function* () {
          // The backup is written by a real child process, which dates it by the real clock. This test starts at that same time:
          // from an earlier day the backup would lie in the future, and such a backup never counts as a young one.
          const start = yield* TestClock.withLive(Clock.currentTimeMillis)
          const daysAgo = (days: number) => start - days * 86_400_000
          for (const days of [45, 44, 40, 1]) yield* insert({ at: daysAgo(days), model: 'opus', cost: 1 })
          yield* TestClock.setTime(start)
          const alone = yield* makeKernel([gated])
          const refused = yield* Effect.flip(alone.invoke(usageArchive, { apply: true }).pipe(withInvocation(human('local'))))
          assert.include(refused.message, 'no verified backup younger than 24 h')
          assert.lengthOf(yield* rows, 4)

          const backed = yield* makeKernel([gated, backupPlugin({ home, dataDir: path.dirname(sqlite), sqlite, expose: false })])
          assert.deepInclude(yield* backed.invoke(usageArchive, { apply: true }).pipe(withInvocation(human('local'))), { deleted: 3 })
          assert.lengthOf(yield* rows, 1)
          assert.lengthOf(yield* backups, 1)
          yield* insert({ at: daysAgo(42), model: 'opus', cost: 1 })
          yield* TestClock.adjust('23 hours')
          // 23 hours on, the backup taken first is still young enough.
          assert.deepInclude(yield* backed.invoke(usageArchive, { apply: true }).pipe(withInvocation(human('local'))), { deleted: 1 })
          assert.lengthOf(yield* backups, 1)
        }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, SqliteClient.layer({ filename: sqlite }))))
      }).pipe(Effect.provide(NodeServices.layer)),
    // A real backup: a VACUUM INTO, a tar.gz written and read back twice.
    30_000,
  )

  it.effect('a store with no database file refuses instead of archiving somewhere else', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flatMap(makeKernel([usagePlugin]), kernel =>
        Effect.flip(kernel.invoke(usageArchive, { olderThanDays: 30 }).pipe(withInvocation(human('local')))),
      ).pipe(Effect.provide(database))
      assert.deepInclude(refused, { message: 'an in-memory database has no folder to archive beside' })
      const memory = yield* makeKernel([usagePlugin]).pipe(Effect.provide(memoryUsageStore))
      const none = yield* Effect.flip(memory.invoke(usageArchive, { olderThanDays: 30 }).pipe(withInvocation(human('local'))))
      assert.deepInclude(none, { message: 'this usage store has no SQLite table to archive' })
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
