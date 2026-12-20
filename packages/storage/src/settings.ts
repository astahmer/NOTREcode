import { Schema } from 'effect'

/**
 * How a commit reaches the disk. `normal` (default): the WAL is synced at checkpoints, so an app crash loses nothing and
 * an OS crash or power loss can drop the last few writes. `full`: every commit syncs the WAL first.
 */
export const SqliteSynchronous = Schema.Literals(['normal', 'full']).annotate({
  description:
    'normal (default): an app crash loses nothing, an OS crash or power loss can drop the last few writes. full: syncs every commit, slower on every write.',
})
export type SqliteSynchronous = typeof SqliteSynchronous.Type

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
  sqlite: Schema.optionalKey(Schema.Struct({ synchronous: Schema.optionalKey(SqliteSynchronous) })),
  libsql: Schema.optionalKey(LibsqlSettings),
})
export type StorageSettings = typeof StorageSettings.Type
