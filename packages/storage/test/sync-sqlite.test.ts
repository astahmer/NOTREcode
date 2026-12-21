import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { openSyncSqlite } from '@notrecode/storage/sync-sqlite'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The synchronous SQLite a server's chat-bridge router runs on (M60): the Durable Object's `storage.sql.exec` shape, so
 * a write runs when it is issued (the router never reads its rows) and a transaction keeps all its writes or none.
 */
const opened = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'router.sqlite')

  return { filename, sql: yield* openSyncSqlite(filename) }
})

describe('sync sqlite', () => {
  it.effect('runs a write when it is issued, with nothing reading its rows', () =>
    Effect.gen(function* () {
      const { sql } = yield* opened
      sql.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)')
      sql.exec('INSERT INTO notes (body) VALUES (?)', 'first')
      sql.exec('INSERT INTO notes (body) VALUES (?)', 'second')
      assert.deepStrictEqual(sql.exec('SELECT body FROM notes ORDER BY id').toArray(), [{ body: 'first' }, { body: 'second' }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps all of a transaction’s writes, or none when it throws', () =>
    Effect.gen(function* () {
      const { sql } = yield* opened
      sql.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)')
      assert.strictEqual(
        sql.transaction(() => {
          sql.exec('INSERT INTO notes (body) VALUES (?)', 'kept')
          return 'done'
        }),
        'done',
      )
      assert.throws(() =>
        sql.transaction(() => {
          sql.exec('INSERT INTO notes (body) VALUES (?)', 'dropped')
          throw new Error('stop')
        }),
      )
      assert.deepStrictEqual(sql.exec('SELECT body FROM notes').toArray(), [{ body: 'kept' }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('says which file it could not open', () =>
    Effect.gen(function* () {
      const { filename } = yield* opened
      const error = yield* openSyncSqlite(`${filename}/inside-a-file/router.sqlite`).pipe(Effect.flip)
      assert.strictEqual(error._tag, 'SyncSqliteFailed')
      assert.include(error.message, 'inside-a-file')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
