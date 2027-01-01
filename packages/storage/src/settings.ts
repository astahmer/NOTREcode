import { Schema } from 'effect'

/**
 * How a commit reaches the disk. `normal` (default): the WAL is synced at checkpoints (32 MB of log or 30 s, whichever
 * comes first), so an app crash loses nothing and an OS crash or power loss can drop the writes since the last one.
 * `full`: every commit syncs the WAL first.
 */
export const SqliteSynchronous = Schema.Literals(['normal', 'full']).annotate({
  description:
    'normal (default): an app crash loses nothing; an OS crash or power loss can drop about the last 30 seconds, since the log reaches the disk at 32 MB or after 30 seconds of writes. full: syncs every commit, slower on every write.',
})
export type SqliteSynchronous = typeof SqliteSynchronous.Type

/** Who copies SQLite's write log into the database file. */
export const SqliteLogCopy = Schema.Literals(['server', 'thread']).annotate({
  description:
    'server (default): the server copies new writes from the log into the database file itself, and answers nobody meanwhile. thread: a thread of its own does it (about 12 MB of memory), so a slow disk holds up the server less. Read at start.',
})
export type SqliteLogCopy = typeof SqliteLogCopy.Type

/** How many processes a server keeps for long reads: one, or none. */
const SqliteReaders = Schema.Literals([0, 1]).annotate({
  description:
    '1 (default): long reads that allow it, such as the traces list, run in a process of their own, started by the first such read and ended after a minute without one, so the server keeps answering everyone else. 0: they run on the server itself.',
})

/** A remote libSQL database: `libsql://` (Turso), or the `https`/`wss` (`http`/`ws` for a local sqld) URL of a server. */
const LibsqlUrl = Schema.String.check(
  Schema.isPattern(/^(?:libsql|https?|wss?):\/\/\S+$/u, { message: 'expected a remote libSQL URL such as "libsql://my-db.turso.io"' }),
)

/**
 * `secret:ALIAS`, resolved by the runtime's Secrets when the database opens. `secret-ref` is runtime-contracts'
 * `secretReferenceFormat`, written out because runtime-contracts depends on this package through its test kit.
 */
const SecretReference = Schema.String.check(
  Schema.isPattern(/^secret:[A-Za-z0-9_]+$/u, { message: 'the token is a secret reference such as secret:TURSO_TOKEN, never the token itself' }),
).annotate({ format: 'secret-ref' })

/**
 * libSQL's own options. Unset, the driver opens the installation's database file. With `url`, it opens that remote
 * database instead, signed in with `authToken`: a `secret:ALIAS` reference, never the token itself.
 */
export const LibsqlSettings = Schema.Struct({
  url: Schema.optionalKey(LibsqlUrl).annotate({
    description: 'A remote libSQL database (libsql://, https://, wss://). Default: the installation database file.',
  }),
  authToken: Schema.optionalKey(SecretReference).annotate({ description: 'The remote database token as a secret reference, such as secret:TURSO_TOKEN.' }),
})
export type LibsqlSettings = typeof LibsqlSettings.Type

/** The `storage` section of the installation config: which driver opens the database, and that driver's own options. */
export const StorageSettings = Schema.Struct({
  /**
   * The driver that opens the database (`sqlite` when unset), from the ones the running profile loaded. An installation
   * setting: it is read once at boot, and a driver a profile does not load is rejected with the ids it does.
   */
  driver: Schema.optionalKey(Schema.NonEmptyString),
  pluginKvQuotaBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Plugin storage limit in bytes for keys and JSON values across all owners of each plugin. Default 5 MB per plugin.',
  }),
  sqlite: Schema.optionalKey(
    Schema.Struct({
      synchronous: Schema.optionalKey(SqliteSynchronous),
      logCopy: Schema.optionalKey(SqliteLogCopy),
      readers: Schema.optionalKey(SqliteReaders),
    }),
  ),
  libsql: Schema.optionalKey(LibsqlSettings),
})
export type StorageSettings = typeof StorageSettings.Type
