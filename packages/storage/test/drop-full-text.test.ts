import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { dropFullTextTable } from '@notrecode/storage/drop-full-text'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Fiber, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

const open = (filename: string) =>
  Effect.map(Layer.build(SqlitePlatform.node({ filename })), context => Effect.provide(Effect.service(SqlClient.SqlClient), context)).pipe(Effect.flatten)

const tables = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<{ name: string }>`SELECT name FROM sqlite_master WHERE name LIKE 'old%'`, rows => rows.map(row => row.name))

const rowsLeft = (sql: SqlClient.SqlClient) => Effect.map(sql<{ n: number }>`SELECT count(*) AS n FROM old_content`, rows => rows[0]?.n)

const withIndex = (filename: string) =>
  Effect.gen(function* () {
    const sql = yield* open(filename)
    yield* sql`CREATE TABLE notes (body TEXT NOT NULL)`
    yield* sql`CREATE VIRTUAL TABLE old USING fts5(text)`
    yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) INSERT INTO old (text) SELECT 'word' || i FROM n`

    return sql
  })

const drop = (sql: SqlClient.SqlClient) => Effect.provideService(dropFullTextTable('old'), SqlClient.SqlClient, sql)

/** Lets the forked drop run up to its next pause: opening its connection is not on the test's clock. */
const until = (sql: SqlClient.SqlClient, left: number) => Effect.repeat(Effect.andThen(Effect.yieldNow, rowsLeft(sql)), { until: rows => rows === left })

describe('dropFullTextTable', () => {
  it.effect('empties the table in steps another writer gets between, and a drop that was cut goes on', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const sql = yield* withIndex(path.join(yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped()), 'index.db'))
      const cut = yield* Effect.forkChild(drop(sql))
      yield* until(sql, 450)
      yield* sql`INSERT INTO notes (body) VALUES ('between two steps')`
      yield* Fiber.interrupt(cut)
      assert.strictEqual(yield* rowsLeft(sql), 450)

      const rest = yield* Effect.forkChild(drop(sql))
      yield* until(sql, 400)
      yield* TestClock.adjust('1 minute')
      yield* Fiber.join(rest)
      assert.deepStrictEqual(yield* tables(sql), [])
      assert.deepStrictEqual(yield* sql`SELECT body FROM notes`, [{ body: 'between two steps' }])
      assert.deepStrictEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: 'ok' }])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('drops the table of an in-memory database at once', () =>
    Effect.gen(function* () {
      const sql = yield* withIndex(':memory:')
      yield* drop(sql)
      assert.deepStrictEqual(yield* tables(sql), [])
    }),
  )
})
