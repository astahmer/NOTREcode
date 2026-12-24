import { Clock, Effect, Schedule, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { openSyncSqlite, SyncSqliteFailed } from './sync-sqlite.ts'

/** Rows one step deletes: 18 ms at most on a copy of the owner's database, where 200 took up to 241 ms on a busy disk (a Linux host, 2026-12-24). */
const stepRows = 50

/**
 * The hidden tables that grow with the text, each with its key and the rows to delete. FTS5 keeps its own records under
 * the first ten ids of the data table: they stay until the drop.
 */
const hiddenTables = [
  { part: 'content', key: 'id', where: 'true' },
  { part: 'docsize', key: 'id', where: 'true' },
  { part: 'idx', key: 'segid, term', where: 'true' },
  { part: 'data', key: 'id', where: 'id > 10' },
] as const

const decodeFiles = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ file: Schema.String })))

const isLocked = (error: SyncSqliteFailed) => error.message.includes('locked')

/**
 * Drops an FTS5 table that keeps its own text without holding the database for long. `DROP TABLE` frees every page in one
 * transaction, so its hold grows with the table. The hidden tables that hold its rows are emptied a few rows per
 * transaction first, each step followed by a pause as long as the step.
 *
 * SQLite refuses such deletes on an ordinary connection, so they run on one of their own that waits 5 ms for another
 * writer and tries again. Nothing may search the table any more. A drop that was cut goes on where it stopped when it is
 * called again.
 */
export const dropFullTextTable = Effect.fn('storage drop full-text table')(function* (table: string) {
  const sql = yield* SqlClient.SqlClient
  const [main] = yield* sql`SELECT file FROM pragma_database_list WHERE name = 'main'`.pipe(Effect.flatMap(decodeFiles), Effect.orDie)
  // An in-memory database has no file to open twice, and nobody who waits for it.
  if (main !== undefined && main.file !== '') {
    const file = main.file
    yield* Effect.scoped(
      Effect.gen(function* () {
        const hidden = yield* openSyncSqlite(file, { hiddenTables: 'writable', busyMillis: 5 })
        // The server's own connection copies the log; copying it here would add that to a step.
        hidden.exec('PRAGMA wal_autocheckpoint = 0')
        const locking = <A>(run: () => A) =>
          Effect.try({
            try: run,
            catch: cause =>
              new SyncSqliteFailed({
                message: `a step of dropping ${table} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                hint: 'Nothing is lost and search does not use this table; the next server start goes on with it.',
              }),
          }).pipe(Effect.retry({ while: isLocked, schedule: Schedule.spaced('50 millis'), times: 300 }))
        const step = ({ part, key, where }: (typeof hiddenTables)[number]) =>
          locking(() => {
            const name = `"${table}_${part}"`
            const rows = `SELECT ${key} FROM ${name} WHERE ${where} LIMIT ${stepRows}`
            // Reads the pages from the disk before the lock is taken: a slow disk then keeps no other writer waiting.
            hidden.exec(`SELECT * FROM ${name} WHERE ${where} LIMIT ${stepRows}`)

            return hidden.transaction(() => hidden.exec(`DELETE FROM ${name} WHERE (${key}) IN (${rows}) RETURNING 1`).toArray().length)
          })
        for (const each of hiddenTables) {
          let deleted = stepRows
          // One transaction at a time, and the pause between them is the point.
          while (deleted === stepRows) {
            const started = yield* Clock.currentTimeMillis
            deleted = yield* step(each)
            yield* Effect.sleep(Math.max(1, (yield* Clock.currentTimeMillis) - started))
          }
        }
        // Here and not on the server's connection, where the statement would also copy the log the steps left.
        yield* locking(() => hidden.exec(`DROP TABLE IF EXISTS "${table}"`))
      }),
    )
  } else yield* sql`DROP TABLE IF EXISTS ${sql(table)}`
})
