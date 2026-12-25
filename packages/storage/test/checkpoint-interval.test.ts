import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schedule } from 'effect'
import { TestClock } from 'effect/testing'
import { SqlClient } from 'effect/sql'
import { SqlitePlatform } from '../src/platform-sqlite.ts'
import { StatementCounts } from '../src/statement-counts.ts'

/** SQLite's own default copies the log back every 1000 pages, so a page a busy server changes often is written each time. */
describe('the database log', () => {
  it.effect('holds thousands of changed pages before they are copied into the database', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-checkpoint-' }), 'store.sqlite')
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE counter (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`
        yield* sql`INSERT INTO counter (id, value) VALUES (1, 0)`
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`
        // One changed page per commit.
        yield* Effect.forEach(Array.from({ length: 1_500 }), () => sql`UPDATE counter SET value = value + 1 WHERE id = 1`, { discard: true })
        const [wal] = yield* sql<{ readonly log: number; readonly checkpointed: number }>`PRAGMA wal_checkpoint(NOOP)`
        assert.strictEqual(wal?.log, 1_500, 'the log was not copied back and started over')
        assert.isAtMost(wal?.checkpointed ?? 0, 0)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('is copied into the database after a while, however few pages changed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-checkpoint-' }), 'store.sqlite')
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* StatementCounts.start(sql)
        yield* sql`CREATE TABLE counter (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`
        // The copy runs on the real clock; without it this never succeeds and the test times out.
        yield* sql<{ readonly log: number; readonly checkpointed: number }>`PRAGMA wal_checkpoint(NOOP)`.pipe(
          Effect.filterOrFail(([wal]) => wal !== undefined && wal.log > 0 && wal.checkpointed === wal.log),
          Effect.retry({ schedule: Schedule.spaced('5 millis') }),
          TestClock.withLive,
        )
        const copy = StatementCounts.read(sql)?.statements.find(({ statement }) => statement === 'PRAGMA wal_checkpoint(PASSIVE)')
        assert.deepStrictEqual([...(copy?.callers.keys() ?? [])], ['write log copy'])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename, copyLogEvery: '10 millis' })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
