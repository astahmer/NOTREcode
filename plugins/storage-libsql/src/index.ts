import { LibsqlClient } from '@effect/sql-libsql'
import { type Client, createClient, type InArgs, type InStatement, type ResultSet, type Row, type Transaction, type TransactionMode } from '@libsql/client'
import type { StorageDriver, StorageOpenOptions } from '@notrecode/storage'
import { Effect, Layer, Redacted, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

/** libSQL opens a local file read-write or not at all, so a read-only open is refused rather than quietly granted writes. */
export class LibsqlReadonlyUnsupported extends Schema.TaggedError<LibsqlReadonlyUnsupported>()('LibsqlReadonlyUnsupported', {
  filename: Schema.String,
  hint: Schema.String,
}) {}

/** `storage.libsql.authToken` names a secret, and the open was given nothing to resolve it with. */
class LibsqlTokenUnresolvable extends Schema.TaggedError<LibsqlTokenUnresolvable>()('LibsqlTokenUnresolvable', {
  ref: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Where the client connects: the installation's file, or `storage.libsql.url` signed in with the token its
 * `secret:ALIAS` resolves to. The token stays `Redacted` until the client is created.
 */
export const libsqlConnection = Effect.fn('libsql connection resolve')(function* (options: StorageOpenOptions) {
  const url = options.libsql?.url
  if (url === undefined) return { url: `file:${options.filename}`, remote: false }
  const ref = options.libsql?.authToken
  if (ref === undefined) return { url, remote: true }
  if (options.resolveSecret === undefined)
    return yield* new LibsqlTokenUnresolvable({
      ref,
      hint: 'Open the database through the runtime, which resolves secret references, or pass resolveSecret to openStorage.',
    })

  return { url, remote: true, authToken: yield* options.resolveSecret(ref) }
})

const toBytes = (value: unknown) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)

/** A row shaped like libSQL's (indexed and named, `length` hidden) whose BLOB columns read as `Uint8Array`. */
const rowWithBytes = (row: Row, columns: ReadonlyArray<string>): Row => {
  const next: Row = { length: row.length }
  Object.defineProperty(next, 'length', { enumerable: false })
  columns.forEach((column, index) => {
    Object.defineProperty(next, index, { value: toBytes(row[index]) })
    if (!Object.hasOwn(next, column)) Object.defineProperty(next, column, { value: toBytes(row[index]), enumerable: true, writable: true, configurable: true })
  })
  return next
}

/**
 * The storage port promises a BLOB back as the `Uint8Array` it was written as, which is what the SQLite clients return;
 * libSQL returns an `ArrayBuffer`. Rows with no BLOB pass through untouched.
 */
const withBytes = (result: ResultSet): ResultSet =>
  result.rows.some(row => Array.from(row).some(value => value instanceof ArrayBuffer))
    ? {
        columns: result.columns,
        columnTypes: result.columnTypes,
        rowsAffected: result.rowsAffected,
        lastInsertRowid: result.lastInsertRowid,
        rows: result.rows.map(row => rowWithBytes(row, result.columns)),
        toJSON: () => result.toJSON(),
      }
    : result

const bytesTransaction = (transaction: Transaction): Transaction => ({
  execute: statement => transaction.execute(statement).then(withBytes),
  batch: statements => transaction.batch(statements).then(results => results.map(withBytes)),
  executeMultiple: sql => transaction.executeMultiple(sql),
  rollback: () => transaction.rollback(),
  commit: () => transaction.commit(),
  close: () => transaction.close(),
  get closed() {
    return transaction.closed
  },
})

const bytesClient = (client: Client): Client => ({
  execute: (statement: InStatement, args?: InArgs) =>
    (typeof statement === 'string' ? client.execute(statement, args) : client.execute(statement)).then(withBytes),
  batch: (statements, mode) => client.batch(statements, mode).then(results => results.map(withBytes)),
  migrate: statements => client.migrate(statements).then(results => results.map(withBytes)),
  transaction: (mode?: TransactionMode) => client.transaction(mode).then(bytesTransaction),
  executeMultiple: sql => client.executeMultiple(sql),
  sync: () => client.sync(),
  close: () => client.close(),
  reconnect: () => client.reconnect(),
  get closed() {
    return client.closed
  },
  get protocol() {
    return client.protocol
  },
})

/** The file pragmas of the SQLite driver, so a plugin's SQL sees one behaviour; a remote server keeps its own journal. */
const pragmas = (options: StorageOpenOptions, remote: boolean) =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.all(
      remote
        ? [sql`PRAGMA foreign_keys = ON`]
        : [
            sql`PRAGMA journal_mode = WAL`,
            sql`PRAGMA busy_timeout = 5000`,
            sql`PRAGMA foreign_keys = ON`,
            options.synchronous === 'full' ? sql`PRAGMA synchronous = FULL` : sql`PRAGMA synchronous = NORMAL`,
            sql`PRAGMA journal_size_limit = 67108864`,
            sql`PRAGMA cache_size = -16000`,
          ],
      { discard: true },
    ),
  )

/**
 * One connection, so the pragmas hold for every statement: libSQL pools connections per client and a pragma only
 * reaches the connection that ran it.
 */
const open = (options: StorageOpenOptions): Layer.Layer<SqlClient.SqlClient, unknown> =>
  options.readonly === true
    ? Layer.effect(
        SqlClient.SqlClient,
        Effect.fail(
          new LibsqlReadonlyUnsupported({
            filename: options.filename,
            hint: 'Open this database with storage.driver sqlite, which supports read-only access, or drop the read-only flag.',
          }),
        ),
      )
    : Layer.unwrap(
        Effect.map(libsqlConnection(options), connection =>
          Layer.provideMerge(
            Layer.effectDiscard(pragmas(options, connection.remote)),
            Layer.unwrap(
              Effect.map(
                Effect.acquireRelease(
                  Effect.sync(() =>
                    createClient({
                      url: connection.url,
                      ...(connection.authToken === undefined ? {} : { authToken: Redacted.value(connection.authToken) }),
                      concurrency: 1,
                    }),
                  ),
                  client => Effect.sync(() => client.close()),
                ),
                client => LibsqlClient.layer({ liveClient: bytesClient(client) }),
              ),
            ),
          ),
        ),
      )

/**
 * libSQL as a `@notrecode/storage` driver, selected with `storage.driver: libsql`: the same SQLite dialect and file format
 * through a different engine and client, so an installation's database opens unchanged under either driver.
 */
export const libsqlDriver: StorageDriver = { id: 'libsql', open }
