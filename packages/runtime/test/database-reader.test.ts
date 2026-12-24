import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { OffThreadReads } from '@notrecode/storage/off-thread-reads'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { type DatabaseReaderOptions, makeDatabaseReader } from '../src/database-reader.ts'

/** A read with no end: only a limit or a kill stops it. */
const endless = (sql: SqlClient.SqlClient) => sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) AS total FROM n`

/** A database with one row, its reader, and every process the reader started. */
const setup = Effect.fnUntraced(function* (options: Omit<DatabaseReaderOptions, 'filename'> = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-reader-' }), 'data.sqlite')
  const sql = Context.get(yield* Layer.build(SqlitePlatform.open({ filename })), SqlClient.SqlClient)
  yield* sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)`
  yield* sql`INSERT INTO notes (body) VALUES ('first')`
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const started: Array<ChildProcessSpawner.ChildProcessHandle> = []
  const recording = ChildProcessSpawner.make(command =>
    Effect.tap(spawner.spawn(command), handle =>
      Effect.sync(() => {
        started.push(handle)
      }),
    ),
  )
  const reader = yield* makeDatabaseReader({ filename, ...options }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recording))
  assert.isDefined(reader, 'a checkout has the child beside it')
  yield* OffThreadReads.offer(sql, reader)

  return { sql, started, reader, bodies: OffThreadReads.rows(sql, sql`SELECT body FROM notes WHERE id > ${0} ORDER BY id`) }
})

// The live clock: every limit here is about a real process.
describe('the database reader', () => {
  it.live('sees the write its caller just committed, and one process serves every read', () =>
    Effect.gen(function* () {
      const { sql, bodies, started } = yield* setup()
      assert.deepStrictEqual(yield* bodies, [{ body: 'first' }])
      yield* sql`INSERT INTO notes (body) VALUES (${'a line\nbreak, é'})`
      assert.deepStrictEqual(yield* bodies, [{ body: 'first' }, { body: 'a line\nbreak, é' }])
      assert.strictEqual(started.length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('stays on the transaction inside one, and sees its uncommitted write', () =>
    Effect.gen(function* () {
      const { sql, bodies, started } = yield* setup()
      const inside = yield* sql.withTransaction(Effect.andThen(sql`INSERT INTO notes (body) VALUES ('second')`, bodies))
      assert.deepStrictEqual(inside, [{ body: 'first' }, { body: 'second' }])
      assert.strictEqual(started.length, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('leaves this thread free while it reads, and a read past its limit ends with an error', () =>
    Effect.gen(function* () {
      const { sql, bodies, started } = yield* setup({ readLimit: '2 seconds' })
      yield* bodies
      const long = yield* Effect.forkChild(Effect.flip(OffThreadReads.rows(sql, endless(sql))), { startImmediately: true })
      assert.deepStrictEqual(yield* sql`SELECT count(*) AS total FROM notes`, [{ total: 1 }])
      assert.isUndefined(long.pollUnsafe(), 'the long read is still running')

      const error = yield* Fiber.join(long)
      assert.strictEqual(error._tag, 'OffThreadReadFailed')
      assert.include(error.message, 'took longer than 2s')
      assert.isFalse(yield* started[0]!.isRunning, 'the process went with its read')
      assert.deepStrictEqual(yield* bodies, [{ body: 'first' }])
      assert.strictEqual(started.length, 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a killed process is a clear error for the read it had, and the next read gets a new one', () =>
    Effect.gen(function* () {
      const { sql, bodies, started } = yield* setup()
      yield* bodies
      const long = yield* Effect.forkChild(Effect.flip(OffThreadReads.rows(sql, endless(sql))), { startImmediately: true })
      yield* started[0]!.kill({ killSignal: 'SIGKILL' })
      const error = yield* Fiber.join(long)
      assert.strictEqual(error._tag, 'OffThreadReadFailed')
      assert.include(error.message, 'gave no answer')
      assert.deepStrictEqual(yield* bodies, [{ body: 'first' }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // A killed process leaves its log behind, and the first connection to open the file reads all of it under a lock. SQLite
  // refuses the others at once (code 261), so without the driver's wait about one start in three failed (2026-12-25).
  it.live('readers that open a file a killed process left behind all answer', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-reader-' })
      const open = path.join(directory, 'open.sqlite')
      const sql = Context.get(yield* Layer.build(SqlitePlatform.open({ filename: open })), SqlClient.SqlClient)
      yield* sql`PRAGMA wal_autocheckpoint = 0`
      yield* sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body BLOB)`
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO notes (body) SELECT zeroblob(3000) FROM n`
      // The file and its log without the index beside them: what is left when the process that wrote them is killed.
      const filename = path.join(directory, 'left.sqlite')
      yield* fs.copyFile(open, filename)
      yield* fs.copyFile(`${open}-wal`, `${filename}-wal`)
      const answers = yield* Effect.forEach(
        [1, 2, 3, 4],
        () => Effect.flatMap(makeDatabaseReader({ filename }), reader => reader!.read('SELECT count(*) AS total FROM notes', [])),
        { concurrency: 'unbounded' },
      )
      assert.deepStrictEqual(answers, [[{ total: 20_000 }], [{ total: 20_000 }], [{ total: 20_000 }], [{ total: 20_000 }]])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('stops starting processes that keep breaking', () =>
    Effect.gen(function* () {
      const { sql, bodies, started } = yield* setup({ readLimit: '300 millis', maxBreaks: 2 })
      const slow = Effect.flip(OffThreadReads.rows(sql, endless(sql)))
      yield* slow
      yield* slow
      const error = yield* Effect.flip(bodies)
      assert.include(error.message, 'stopped 2 times within 10m')
      assert.strictEqual(started.length, 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a statement the database refuses is an error, and the process stays', () =>
    Effect.gen(function* () {
      const { sql, bodies, started } = yield* setup()
      const refused = yield* Effect.flip(OffThreadReads.rows(sql, sql`SELECT body FROM missing`))
      assert.include(refused.message, 'refused')
      const written = yield* Effect.flip(OffThreadReads.rows(sql, sql`INSERT INTO notes (body) VALUES ('second')`))
      assert.include(written.message, 'refused')
      assert.deepStrictEqual(yield* bodies, [{ body: 'first' }])
      assert.strictEqual(started.length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a read in progress ends with an error when the server closes', () =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<Fiber.Fiber<{ readonly message: string }>>()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { sql, bodies } = yield* setup()
          yield* bodies
          yield* Deferred.succeed(
            waiting,
            yield* Effect.forkDetach(Effect.flip(OffThreadReads.rows(sql, endless(sql))).pipe(Effect.orDie), { startImmediately: true }),
          )
        }),
      )
      const error = yield* Effect.flatMap(Deferred.await(waiting), Fiber.join)
      assert.include(error.message, 'stopped')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
