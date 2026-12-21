import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import type { StorageOpenOptions } from './index.ts'
import type { SqliteSynchronous } from './settings.ts'

/**
 * Foreign keys are off by default in SQLite; plugins that declare them expect them enforced.
 *
 * `synchronous`: the client opens the file in WAL mode, where FULL syncs the log on every commit and NORMAL only at
 * checkpoints. NORMAL (the default) loses nothing on a crash of this process and never corrupts the file; an OS crash or
 * power loss can roll back the last commits before a checkpoint. FULL put an fsync on every autocommit write, including
 * each streamed agent event on the bus (`verification/bench/steady-state/README.md`).
 *
 * `journal_size_limit`: SQLite never shrinks the WAL file on its own, so one burst of writes while readers held back the
 * checkpoint left a home's log at 4 GB for good. With a limit, the first write after a checkpoint truncates it back.
 * The limit is 64 MiB.
 */
const withPragmas = <E, R>(client: Layer.Layer<SqlClient.SqlClient, E, R>, synchronous: SqliteSynchronous = 'normal') =>
  Layer.provideMerge(
    Layer.effectDiscard(
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        Effect.all(
          [
            sql`PRAGMA foreign_keys = ON`,
            synchronous === 'full' ? sql`PRAGMA synchronous = FULL` : sql`PRAGMA synchronous = NORMAL`,
            sql`PRAGMA journal_size_limit = 67108864`,
          ],
          { discard: true },
        ),
      ),
    ),
    client,
  )

/** SQLite on Bun (bun:sqlite). Separate entry: the Node client opens with extensions enabled, which Bun on macOS refuses. */
const bun = (options: StorageOpenOptions) =>
  Layer.unwrap(
    Effect.promise(() => import('@effect/sql-sqlite-bun')).pipe(
      Effect.map(module =>
        withPragmas(module.SqliteClient.layer({ filename: options.filename, busyTimeout: '5 seconds', readonly: options.readonly }), options.synchronous),
      ),
    ),
  )

/**
 * SQLite on Node (`node:sqlite` underneath): WAL, foreign keys on. `node:sqlite` waits for another process's lock
 * synchronously, blocking the event loop, so each wait is cut at 100 ms and the statement retried with sleeps in between
 * for `busyWait` (15 s by default): a successor serve's migrations once held the lock 20 s, and the old serve froze 5 s
 * per write before failing.
 */
const node = (options: StorageOpenOptions) =>
  Layer.unwrap(
    Effect.promise(() => import('@effect/sql-sqlite-node')).pipe(
      Effect.map(module =>
        withPragmas(
          module.SqliteClient.layer({
            filename: options.filename,
            busyTimeout: '100 millis',
            busyRetry: options.busyWait ?? '15 seconds',
            readonly: options.readonly,
          }),
          options.synchronous,
        ),
      ),
    ),
  )

/**
 * The SQLite driver this process opens, imported on demand so neither platform loads the other's: `bun:sqlite` under Bun,
 * `node:sqlite` under Node. Bun's `node:sqlite` is built with `SQLITE_OMIT_LOAD_EXTENSION` and refuses the `allowExtension`
 * option the Node driver always passes, so a Bun process that opened through the Node driver died with `Failed to open
 * database` before its first query (a compiled `notre`'s core profile, and its supervisor daemon, both ran as a Bun binary).
 */
const platformSqlite = (options: StorageOpenOptions) => ('Bun' in globalThis ? bun(options) : node(options))

/**
 * SQLite's driver layers, here rather than in the plugin that registers one as `storage.driver`: the last-known-good
 * fallback opens a database while the plugin layer may be broken, so it may name a `packages/` library and never a plugin,
 * and the two must not drift on the pragmas or on which driver each platform gets. `readonly` never writes the file.
 */
export class SqlitePlatform {
  /** The driver for this process: `bun:sqlite` under Bun, `node:sqlite` under Node. */
  static readonly open = platformSqlite
  static readonly bun = bun
  static readonly node = node
}
