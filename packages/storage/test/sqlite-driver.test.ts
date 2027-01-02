import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { migrate, transaction } from '@notrecode/storage'
import { SqlitePlatform } from '../src/platform-sqlite.ts'
import type { SqliteSynchronous } from '@notrecode/storage/settings'

/** A fresh database file per test. */
const databaseWith = (synchronous?: SqliteSynchronous) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()

      return SqlitePlatform.node({ filename: path.join(directory, 'test.db'), synchronous })
    }),
  ).pipe(Layer.provide(NodeServices.layer))

const database = databaseWith()

const notes = {
  plugin: 'notes',
  migrations: [
    {
      id: '001-notes',
      run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`)),
    },
    {
      id: '002-tags',
      run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        Effect.asVoid(sql`CREATE TABLE tags (note_id INTEGER NOT NULL REFERENCES notes(id), tag TEXT NOT NULL)`),
      ),
    },
  ],
}

describe('the SQLite driver', () => {
  it.live('a file database commits in WAL mode without a log sync per commit (synchronous = NORMAL)', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const [journal] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`
      const [sync] = yield* sql<{ readonly synchronous: number }>`PRAGMA synchronous`
      const [cacheSize] = yield* sql<{ readonly cache_size: number }>`PRAGMA cache_size`
      assert.strictEqual(journal?.journal_mode, 'wal')
      assert.strictEqual(sync?.synchronous, 1)
      assert.strictEqual(cacheSize?.cache_size, -16000)
    }).pipe(Effect.provide(database)),
  )

  it.live('synchronous: full syncs every commit (synchronous = FULL)', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const [sync] = yield* sql<{ readonly synchronous: number }>`PRAGMA synchronous`
      assert.strictEqual(sync?.synchronous, 2)
    }).pipe(Effect.provide(databaseWith('full'))),
  )

  it.live('migrations apply once, in order, and are recorded per plugin', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* migrate(notes), ['001-notes', '002-tags'])
      assert.deepStrictEqual(yield* migrate(notes), [])
      const sql = yield* SqlClient.SqlClient
      const rows = yield* sql<{ readonly plugin: string; readonly id: string }>`SELECT plugin, id FROM _migrations ORDER BY id`
      assert.deepStrictEqual(
        rows.map(row => `${row.plugin}/${row.id}`),
        ['notes/001-notes', 'notes/002-tags'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('concurrent migrate calls apply each migration exactly once', () =>
    Effect.gen(function* () {
      const results = yield* Effect.all([migrate(notes), migrate(notes), migrate(notes)], { concurrency: 'unbounded' })
      assert.deepStrictEqual(results.flat().sort(), ['001-notes', '002-tags'])
    }).pipe(Effect.provide(database)),
  )

  // Each migration commits on its own (a booting successor must not hold the write lock for the sum of them): a failing one
  // rolls back only itself, and the next run starts again from it.
  it.live('a failing migration rolls back alone: the ones before it stay applied and recorded', () =>
    Effect.gen(function* () {
      const broken = {
        plugin: 'broken',
        migrations: [
          notes.migrations[0],
          { id: '002-bad', run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`NOT SQL`)) },
        ].filter(m => m !== undefined),
      }
      assert.strictEqual((yield* Effect.exit(migrate(broken)))._tag, 'Failure')
      const sql = yield* SqlClient.SqlClient
      const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes'`
      assert.lengthOf(tables, 1)
      const recorded = yield* sql<{ readonly id: string }>`SELECT id FROM _migrations WHERE plugin = 'broken'`
      assert.deepStrictEqual(
        recorded.map(row => row.id),
        ['001-notes'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('transaction rolls back on failure and foreign keys are enforced', () =>
    Effect.gen(function* () {
      yield* migrate(notes)
      const sql = yield* SqlClient.SqlClient
      const failed = yield* Effect.exit(transaction(Effect.andThen(sql`INSERT INTO notes (id, body) VALUES (1, 'kept?')`, Effect.fail('stop'))))
      assert.strictEqual(failed._tag, 'Failure')
      assert.lengthOf(yield* sql`SELECT * FROM notes`, 0)
      assert.strictEqual((yield* Effect.exit(sql`INSERT INTO tags (note_id, tag) VALUES (99, 'orphan')`))._tag, 'Failure')
    }).pipe(Effect.provide(database)),
  )
})
