import { Effect, Schema, type Scope } from 'effect'

type SqlValue = string | number | null

/** A value SQLite hands back for one column: text, a number (a bigint past 2^53 when the driver reads it so), a blob or NULL. */
type SqlCell = string | number | bigint | Uint8Array | null

/** One result row, by column name. */
type SqlRow = { readonly [column: string]: SqlCell }

/**
 * One SQLite file read and written synchronously, statement by statement: the shape of a Durable Object's
 * `storage.sql.exec`, so rules written for the Cloudflare Worker (the chat-bridge router) run unchanged on a server.
 * Synchronous on purpose: those rules are plain functions that read and write in one go, with nothing to wait on.
 */
export interface SyncSqlite {
  readonly exec: (query: string, ...bindings: Array<SqlValue>) => { readonly toArray: () => Array<SqlRow> }
  /** Runs `body` in one transaction: all of its writes land, or none do. */
  readonly transaction: <A>(body: () => A) => A
}

/** The file could not be opened: its directory is missing or unwritable, or another process holds it locked. */
export class SyncSqliteFailed extends Schema.TaggedError<SyncSqliteFailed>()('SyncSqliteFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What both platforms' synchronous drivers have in common: a prepared statement's `all`, `exec` and `close`. */
interface Driver {
  readonly prepare: (query: string) => { readonly all: (...bindings: Array<SqlValue>) => Array<SqlRow> }
  readonly exec: (query: string) => void
  readonly close: () => void
}

export interface SyncSqliteOptions {
  /** `writable` lets statements change the tables behind an FTS5 table, which Node refuses by default and Bun allows. */
  readonly hiddenTables?: 'refused' | 'writable'
  /** How long a statement waits for another process's lock, blocking this one's event loop. Default 5000. */
  readonly busyMillis?: number
}

/**
 * The driver for this process, imported on demand like `SqlitePlatform.open`: `bun:sqlite` under Bun, `node:sqlite` under
 * Node. The specifiers are variables so neither bundle tries to resolve the other platform's built-in.
 */
const openDriver = async (filename: string, options: SyncSqliteOptions): Promise<Driver> => {
  if ('Bun' in globalThis) {
    const specifier = 'bun:sqlite'
    const module: { readonly Database: new (filename: string) => Driver } = await import(specifier)
    return new module.Database(filename)
  }
  const specifier = 'node:sqlite'
  const module: { readonly DatabaseSync: new (filename: string, options: { readonly defensive?: boolean }) => Driver } = await import(specifier)
  return new module.DatabaseSync(filename, options.hiddenTables === 'writable' ? { defensive: false } : {})
}

/**
 * Opens `filename` for the scope: WAL, a busy timeout (5 s unless told otherwise) and NORMAL sync, the pragmas every other home database gets
 * (`platform-sqlite.ts`), and closes it when the scope ends.
 */
export const openSyncSqlite = (filename: string, options: SyncSqliteOptions = {}): Effect.Effect<SyncSqlite, SyncSqliteFailed, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const driver = await openDriver(filename, options)
        driver.exec('PRAGMA journal_mode = WAL')
        driver.exec(`PRAGMA busy_timeout = ${options.busyMillis ?? 5000}`)
        driver.exec('PRAGMA synchronous = NORMAL')
        return driver
      },
      catch: cause =>
        new SyncSqliteFailed({
          message: `the SQLite file ${filename} could not be opened: ${cause instanceof Error ? cause.message : String(cause)}`,
          hint: 'Check that the installation home is writable and that no other process holds this file, then restart `notre serve`.',
        }),
    }),
    driver => Effect.sync(() => driver.close()),
  ).pipe(
    Effect.map((driver): SyncSqlite => ({
      // Run now, as `storage.sql.exec` does: a write is never followed by `toArray`, and must still land.
      exec: (query, ...bindings) => {
        const rows = driver.prepare(query).all(...bindings)
        return { toArray: () => rows }
      },
      transaction: body => {
        driver.exec('BEGIN IMMEDIATE')
        try {
          const result = body()
          driver.exec('COMMIT')
          return result
        } catch (error) {
          driver.exec('ROLLBACK')
          throw error
        }
      },
    })),
  )
