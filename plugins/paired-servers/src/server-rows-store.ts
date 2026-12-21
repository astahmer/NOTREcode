import { type Migration, migrate } from '@notrecode/storage'
import { Thread } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * What each paired server last answered `threads.list` with, and when, kept in this installation's own SQLite so a
 * restart while that server is off still lists its threads (marked offline) and says when it last answered. A host
 * without storage (a browser, a worker) keeps them in memory only.
 */
const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-server-rows',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE web_app_server_rows (server TEXT PRIMARY KEY, rows TEXT NOT NULL, answered_at INTEGER NOT NULL)`),
    ),
  },
]

const RowsJson = Schema.fromJsonString(Schema.Array(Thread))
const decodeRows = Schema.decodeUnknownOption(RowsJson)
const encodeRows = Schema.encodeSync(RowsJson)

const decodeStored = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ server: Schema.String, rows: Schema.String, answered_at: Schema.Number })))

export interface LastKnown {
  readonly rows: ReadonlyArray<Thread>
  readonly answeredAt: number
}

export interface ServerRowsStore {
  readonly load: Effect.Effect<ReadonlyMap<string, LastKnown>>
  readonly save: (server: string, known: LastKnown) => Effect.Effect<void>
}

const memoryOnly: ServerRowsStore = { load: Effect.succeed(new Map()), save: () => Effect.void }

/** The table when this installation has SQL storage; nothing persisted otherwise. A failing write is logged, never thrown. */
export const makeServerRowsStore: Effect.Effect<ServerRowsStore> = Effect.gen(function* () {
  const found = yield* Effect.serviceOption(SqlClient.SqlClient)
  if (Option.isNone(found)) return memoryOnly
  const sql = found.value
  // The ledger and the table keep the name they were created under, when this plugin was web-app's half.
  const ready = yield* migrate({ plugin: 'web-app', migrations }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.as(true),
    Effect.catchCause(cause => Effect.as(Effect.logWarning('paired servers’ last rows are kept in memory only', { cause }), false)),
  )

  if (!ready) return memoryOnly
  return {
    load: sql`SELECT server, rows, answered_at FROM web_app_server_rows`.pipe(
      Effect.flatMap(decodeStored),
      Effect.map(
        stored =>
          new Map(
            stored.flatMap(row => Option.toArray(Option.map(decodeRows(row.rows), rows => [row.server, { rows, answeredAt: row.answered_at }] as const))),
          ),
      ),
      Effect.catchCause(cause => Effect.as(Effect.logWarning('paired servers’ last rows could not be read', { cause }), new Map<string, LastKnown>())),
    ),
    save: (server, known) =>
      sql`INSERT INTO web_app_server_rows (server, rows, answered_at) VALUES (${server}, ${encodeRows(known.rows)}, ${known.answeredAt})
          ON CONFLICT (server) DO UPDATE SET rows = excluded.rows, answered_at = excluded.answered_at`.pipe(
        Effect.asVoid,
        Effect.catchCause(cause => Effect.logWarning('paired server rows not saved', { server, cause })),
      ),
  }
}).pipe(Effect.withSpan('server rows store open'))
