import { type Migration, migrate } from '@notrecode/storage'
import { ClientInfo } from '@notrecode/transport/client'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type HistorySession, ServerClientsStorageFailure, type SessionParticipant, SessionTransport, SessionVia } from './contracts.ts'

/**
 * One row per session, opened when the transport opens it and closed when it closes (never one row per call). The table
 * appears with the first tracked session, not at boot: an installation whose server nobody reaches keeps no table.
 */
const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-server-client-sessions',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE server_client_sessions (
          id TEXT PRIMARY KEY,
          transport TEXT NOT NULL,
          participant TEXT NOT NULL,
          participant_kind TEXT NOT NULL,
          installation TEXT,
          via TEXT NOT NULL,
          client_kind TEXT,
          client_name TEXT,
          client_version TEXT,
          host TEXT,
          os_user TEXT,
          remote_address TEXT,
          remote INTEGER NOT NULL,
          opened_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          closed_at INTEGER,
          calls INTEGER NOT NULL
        )`
        yield* sql`CREATE INDEX server_client_sessions_pair ON server_client_sessions (participant, host)`
      }),
    ),
  },
  {
    id: '002-server-client-notices',
    // The notification key is the pair, not a session: a browser or an idling CLI that reopens its record keeps the same
    // id (an HTTP session's key) or a new one, and either way the owner already heard about that machine.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE server_client_notices (
          participant TEXT NOT NULL,
          host TEXT NOT NULL,
          notified_at INTEGER NOT NULL,
          PRIMARY KEY (participant, host)
        )`
        // Sessions recorded before this table existed were announced by `seenBefore`, which read the session rows: seed
        // the pairs already present so an upgrade never re-announces a machine the owner has met.
        yield* sql`INSERT INTO server_client_notices (participant, host, notified_at)
          SELECT participant, COALESCE(host, remote_address, ''), MIN(opened_at) FROM server_client_sessions
          WHERE remote = 1 GROUP BY participant, COALESCE(host, remote_address, '')`
      }),
    ),
  },
  {
    id: '003-server-client-platform',
    // The device list names a browser after its platform ("NOTREcode web on Mac"); a closed session must keep it.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE server_client_sessions ADD COLUMN client_platform TEXT`)),
  },
  {
    id: '004-server-client-names',
    // What a browser login or a paired device named itself here (`clients.rename`), keyed `login:<id>` or `participant:<id>`.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE server_client_names (key TEXT PRIMARY KEY, name TEXT NOT NULL, named_at INTEGER NOT NULL)`),
    ),
  },
]

const NameRow = Schema.Struct({ key: Schema.String, name: Schema.String })
const decodeNames = Schema.decodeUnknownEffect(Schema.Array(NameRow))

/** A session as the transport announced it, flattened for the row. */
export interface StoredSession {
  readonly id: string
  readonly transport: SessionTransport
  readonly participant: SessionParticipant
  readonly via: SessionVia
  readonly client: ClientInfo | null
  readonly remoteAddress: string | null
  readonly remote: boolean
  readonly openedAt: number
  readonly lastSeenAt: number
  readonly calls: number
}

const HistoryRow = Schema.Struct({
  id: Schema.String,
  transport: SessionTransport,
  participant: Schema.String,
  participant_kind: Schema.String,
  installation: Schema.NullOr(Schema.String),
  via: SessionVia,
  client_kind: Schema.NullOr(Schema.String),
  client_name: Schema.NullOr(Schema.String),
  client_version: Schema.NullOr(Schema.String),
  client_platform: Schema.NullOr(Schema.String),
  host: Schema.NullOr(Schema.String),
  os_user: Schema.NullOr(Schema.String),
  remote_address: Schema.NullOr(Schema.String),
  remote: Schema.Number,
  opened_at: Schema.Number,
  last_seen_at: Schema.Number,
  closed_at: Schema.NullOr(Schema.Number),
  calls: Schema.Number,
})
type HistoryRow = typeof HistoryRow.Type
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(HistoryRow))

const storageFailure = (cause: { readonly message: string }) =>
  new ServerClientsStorageFailure({
    message: `server client sessions could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

/** A client's self-reported identity from its columns, or null when it never said. */
const clientOf = (row: HistoryRow): ClientInfo | null => {
  if (row.client_kind === null) return null
  const pairs = [
    ['kind', row.client_kind],
    ['name', row.client_name],
    ['version', row.client_version],
    ['host', row.host],
    ['user', row.os_user],
    ['platform', row.client_platform],
  ] as const
  const decoded = Schema.decodeUnknownOption(ClientInfo)(Object.fromEntries(pairs.filter(([, value]) => value !== null)))
  return Option.isSome(decoded) ? decoded.value : null
}

const historyOf = (row: HistoryRow): HistorySession => ({
  id: row.id,
  transport: row.transport,
  participant: { id: row.participant, kind: row.participant_kind, installation: row.installation },
  via: row.via,
  client: clientOf(row),
  remoteAddress: row.remote_address,
  remote: row.remote !== 0,
  openedAt: row.opened_at,
  lastSeenAt: row.last_seen_at,
  closedAt: row.closed_at,
  calls: row.calls,
})

export const makeSessionStore = Effect.fn('server clients store open')(function* (sql: SqlClient.SqlClient) {
  // Created by the first tracked session: a process that never serves keeps no table.
  const ready = yield* Effect.cached(
    migrate({ plugin: 'server-clients', migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure)),
  )
  const run = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
    Effect.flatMap(ready, () => effect.pipe(Effect.mapError(storageFailure)))

  const insertOpened = (session: StoredSession) =>
    run(
      Effect.as(
        sql`INSERT OR REPLACE INTO server_client_sessions
          (id, transport, participant, participant_kind, installation, via, client_kind, client_name, client_version, client_platform, host, os_user, remote_address, remote, opened_at, last_seen_at, closed_at, calls)
          VALUES (${session.id}, ${session.transport}, ${session.participant.id}, ${session.participant.kind}, ${session.participant.installation},
            ${session.via}, ${session.client?.kind ?? null}, ${session.client?.name ?? null}, ${session.client?.version ?? null},
            ${session.client?.platform ?? null}, ${session.client?.host ?? null}, ${session.client?.user ?? null}, ${session.remoteAddress}, ${session.remote ? 1 : 0},
            ${session.openedAt}, ${session.lastSeenAt}, ${null}, ${session.calls})`,
        undefined,
      ),
    )

  const markClosed = (options: { readonly id: string; readonly closedAt: number; readonly lastSeenAt: number; readonly calls: number }) =>
    run(
      Effect.as(
        sql`UPDATE server_client_sessions SET closed_at = ${options.closedAt}, last_seen_at = ${options.lastSeenAt}, calls = ${options.calls}
          WHERE id = ${options.id} AND closed_at IS NULL`,
        undefined,
      ),
    )

  /** Rows a crashed server left open (`closed_at IS NULL`) are closed now, so history never lists a session as live. */
  const closeDangling = (now: number) =>
    run(Effect.map(sql`UPDATE server_client_sessions SET closed_at = ${now} WHERE closed_at IS NULL RETURNING id`, rows => rows.length))

  const history = (options: { readonly limit: number; readonly participant: string | undefined }) => {
    const columns =
      'id, transport, participant, participant_kind, installation, via, client_kind, client_name, client_version, client_platform, host, os_user, remote_address, remote, opened_at, last_seen_at, closed_at, calls'
    return run(
      Effect.flatMap(
        options.participant === undefined
          ? sql`SELECT ${sql.literal(columns)} FROM server_client_sessions ORDER BY opened_at DESC, id DESC LIMIT ${options.limit}`
          : sql`SELECT ${sql.literal(columns)} FROM server_client_sessions WHERE participant = ${options.participant} ORDER BY opened_at DESC, id DESC LIMIT ${options.limit}`,
        decodeRows,
      ),
    ).pipe(Effect.map(rows => rows.map(historyOf)))
  }

  /**
   * Claims the (participant, host) pair for one notification: true only for the first session to arrive from it, so the
   * owner hears once per machine however many sessions, reconnects or restarts follow. One conditional insert, so two
   * transports opening at once cannot both claim it.
   */
  const claimPair = (options: { readonly participant: string; readonly host: string; readonly at: number }) =>
    run(
      Effect.map(
        sql`INSERT INTO server_client_notices (participant, host, notified_at)
          VALUES (${options.participant}, ${options.host}, ${options.at})
          ON CONFLICT (participant, host) DO NOTHING
          RETURNING participant`,
        rows => rows.length > 0,
      ),
    )

  const prune = (olderThan: number) =>
    run(Effect.map(sql`DELETE FROM server_client_sessions WHERE closed_at IS NOT NULL AND opened_at < ${olderThan} RETURNING id`, rows => rows.length))

  const names = () =>
    run(Effect.flatMap(sql`SELECT key, name FROM server_client_names`, decodeNames)).pipe(Effect.map(rows => new Map(rows.map(row => [row.key, row.name]))))

  const setName = (options: { readonly key: string; readonly name: string | null; readonly at: number }) =>
    run(
      Effect.asVoid(
        options.name === null
          ? sql`DELETE FROM server_client_names WHERE key = ${options.key}`
          : sql`INSERT INTO server_client_names (key, name, named_at) VALUES (${options.key}, ${options.name}, ${options.at})
              ON CONFLICT (key) DO UPDATE SET name = excluded.name, named_at = excluded.named_at`,
      ),
    )

  return { insertOpened, markClosed, closeDangling, history, claimPair, prune, names, setName }
})

export type SessionStore = Effect.Success<ReturnType<typeof makeSessionStore>>
