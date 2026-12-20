import { Clock, Effect, type Layer, type Redacted, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import type { SqlError } from 'effect/sql/SqlError'
import type { LibsqlSettings, SqliteSynchronous, StorageSettings } from './settings.ts'

export interface Migration {
  /** Stable and unique within the plugin; applied migrations are recorded by id, so never rename one. */
  readonly id: string
  readonly run: Effect.Effect<void, SqlError, SqlClient.SqlClient>
}

/** Runs `effect` in one SQLite transaction; a failure or defect rolls everything back. */
export const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql.withTransaction(effect))

/**
 * The clients whose `_migrations` ledger this process already created, so a boot pays that one statement once and not
 * once per plugin. Keyed by the client object: a reopened database is a new client, and creates the ledger again.
 */
const ledgerReady = new WeakSet<SqlClient.SqlClient>()

/**
 * Applies a plugin's pending migrations in order, in one transaction, and records them in `_migrations`. Each plugin
 * owns its migrations, so plugins never coordinate schema changes with each other. Safe to call on every start: a call
 * with nothing pending reads the ledger and writes nothing, so a warm boot opens no transaction per plugin.
 */
export const migrate = (options: { readonly plugin: string; readonly migrations: ReadonlyArray<Migration> }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    if (!ledgerReady.has(sql)) {
      yield* sql`CREATE TABLE IF NOT EXISTS _migrations (plugin TEXT NOT NULL, id TEXT NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (plugin, id))`
      ledgerReady.add(sql)
    }
    const recorded = new Set((yield* sql<{ readonly id: string }>`SELECT id FROM _migrations WHERE plugin = ${options.plugin}`).map(row => row.id))
    // Everything is already applied, and a transaction could only re-read what this read saw: return without opening one.
    if (options.migrations.every(migration => recorded.has(migration.id))) return []
    return yield* transaction(
      Effect.gen(function* () {
        const done = new Set((yield* sql<{ readonly id: string }>`SELECT id FROM _migrations WHERE plugin = ${options.plugin}`).map(row => row.id))
        const pending = options.migrations.filter(migration => !done.has(migration.id))
        // Migrations depend on the ones before them, so they run strictly in order.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- order is the point
        for (const migration of pending) {
          yield* migration.run
          yield* sql`INSERT INTO _migrations (plugin, id, applied_at) VALUES (${options.plugin}, ${migration.id}, ${yield* Clock.currentTimeMillis})`
        }

        return pending.map(migration => migration.id)
      }),
    )
  }).pipe(Effect.withSpan('storage migrate', { attributes: { plugin: options.plugin } }))

/** What a driver opens: one database file, or a Durable Object's storage, becomes the `SqlClient` plugins program against. */
export interface StorageOpenOptions {
  readonly filename: string
  readonly readonly?: boolean | undefined
  readonly synchronous?: SqliteSynchronous | undefined
  readonly libsql?: LibsqlSettings | undefined
  /** Resolves a `secret:ALIAS` a driver's options name; a driver that needs one fails to open without it. */
  readonly resolveSecret?: ((ref: string) => Effect.Effect<Redacted.Redacted<string>, unknown>) | undefined
}

/**
 * The implementation a profile plugs in: the SQL API plugins write against is Effect's `SqlClient`, so a driver only
 * decides how that client is opened (a file, an in-memory database, another engine behind the same dialect). A provider
 * registers one under a unique id and callers select it with `storage.driver`.
 */
export interface StorageDriver {
  /** The id `storage.driver` names (`sqlite`). Unique among the drivers a profile loads: `openStorage` refuses two. */
  readonly id: string
  readonly open: (options: StorageOpenOptions) => Layer.Layer<SqlClient.SqlClient, unknown>
}

/** The configured `storage.driver` is not among the drivers this profile loaded, so nothing was opened. */
export class StorageDriverUnknown extends Schema.TaggedError<StorageDriverUnknown>()('StorageDriverUnknown', {
  driver: Schema.String,
  known: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

/** More than one loaded driver advertises the configured id, so which one opened would depend on registration order. */
export class StorageDriverAmbiguous extends Schema.TaggedError<StorageDriverAmbiguous>()('StorageDriverAmbiguous', {
  driver: Schema.String,
  registrations: Schema.Int,
  hint: Schema.String,
}) {}

/**
 * The layer that opens the configured driver, resolved once: `storage.driver` (else `sqlite`) among the drivers the
 * profile loaded, opened with that driver's own options. Boot fails clearly instead of guessing: an id no driver claims
 * names the ones the profile has, and an id several drivers claim refuses rather than taking whichever registered first.
 */
export const openStorage = Effect.fn('storage open')(function* (options: {
  readonly drivers: ReadonlyArray<StorageDriver>
  readonly filename: string
  readonly settings?: StorageSettings | undefined
  readonly readonly?: boolean | undefined
  readonly resolveSecret?: StorageOpenOptions['resolveSecret']
}): Effect.fn.Return<Layer.Layer<SqlClient.SqlClient, unknown>, StorageDriverUnknown | StorageDriverAmbiguous> {
  const id = options.settings?.driver ?? 'sqlite'
  const claiming = options.drivers.filter(candidate => candidate.id === id)
  if (claiming.length > 1)
    return yield* new StorageDriverAmbiguous({
      driver: id,
      registrations: claiming.length,
      hint: `${claiming.length} loaded drivers advertise storage.driver '${id}', so the one that opened would depend on registration order. Keep one driver with id '${id}' and drop the other from runtimeProfile({ storageDrivers }), or give the other driver its own id.`,
    })
  const driver = claiming[0]
  if (driver === undefined)
    return yield* new StorageDriverUnknown({
      driver: id,
      known: options.drivers.map(candidate => candidate.id),
      hint: `Set storage.driver to one of the loaded drivers (${options.drivers.map(candidate => candidate.id).join(', ')}), or load the plugin that provides it.`,
    })

  return driver.open({
    filename: options.filename,
    readonly: options.readonly,
    synchronous: options.settings?.sqlite?.synchronous,
    libsql: options.settings?.libsql,
    resolveSecret: options.resolveSecret,
  })
})
