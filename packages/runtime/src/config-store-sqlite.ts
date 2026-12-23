import { ConfigStore, ConfigStoreFailure, type ConfigStoreShape, type ConfigTarget, type JsonObject } from '@notrecode/runtime-contracts/services'
import { migrate } from '@notrecode/storage'
import { Effect, Layer, Option, PubSub, Schema, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { ConfigStores } from './config-store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const JsonObjectFromString = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

const migrations = [
  {
    id: '001-config-documents',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE IF NOT EXISTS config_documents (target TEXT PRIMARY KEY, document TEXT NOT NULL, updated_at INTEGER NOT NULL)`),
    ),
  },
]

/**
 * Configuration documents in SQLite, one row per target (`installation`, `project:<dir>`, `thread:<id>`). The same three
 * calls as the file store, so a host without a writable home (a Durable Object, a container) boots and live-reloads
 * from its database. `changes` carries the writes made through this store; another process writing the same table is
 * seen at the next apply.
 */
const makeSqliteConfigStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'config-store', migrations })
  // audit-justified unbounded-queue: one notification per config write, at human speed; a dropped one would leave a scope unreloaded
  const written = yield* PubSub.unbounded<ConfigTarget>()
  const editing = yield* Semaphore.make(1)

  const location = (target: ConfigTarget) => `sqlite:config_documents/${ConfigStores.keyOf(target)}`
  const failure = (target: ConfigTarget, verb: 'read' | 'write') => (error: { readonly message: string }) =>
    new ConfigStoreFailure({
      location: location(target),
      reason: verb === 'read' ? 'unreadable' : 'unwritable',
      message: `could not ${verb} ${location(target)}: ${error.message}`,
      hint: 'Check that the database is open and writable; `notre config location` names the row.',
    })
  const store: ConfigStoreShape = {
    location,
    read: target =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly document: string }>`SELECT document FROM config_documents WHERE target = ${ConfigStores.keyOf(target)}`

        const row = rows[0]
        if (row === undefined) return Option.none<JsonObject>()
        return Option.some(
          yield* Schema.decodeUnknownEffect(JsonObjectFromString)(row.document).pipe(
            Effect.mapError(
              error =>
                new ConfigStoreFailure({
                  location: location(target),
                  reason: 'malformed',
                  message: `${location(target)}: not a JSON object (${error.message})`,
                  hint: 'Write the scope again with `notre config edit`, or delete the row to start from defaults.',
                }),
            ),
          ),
        )
      }).pipe(Effect.catchTag('SqlError', failure(target, 'read'))),
    write: (target, document) =>
      Effect.gen(function* () {
        const key = ConfigStores.keyOf(target)
        const text = JSON.stringify(document)
        yield* sql`INSERT INTO config_documents (target, document, updated_at) VALUES (${key}, ${text}, ${WallClock.currentTimeMillis()})
          ON CONFLICT (target) DO UPDATE SET document = excluded.document, updated_at = excluded.updated_at`
        yield* PubSub.publish(written, target)
      }).pipe(Effect.mapError(failure(target, 'write'))),
    changes: Stream.fromPubSub(written),
    // Another process's row is seen at the next apply, so there is no watcher to wait for.
    armed: Effect.void,
    unwatched: Effect.succeed([]),
    listProfiles: where =>
      Effect.gen(function* () {
        const prefix = ConfigStores.profilePrefix(where.project)
        const rows = yield* sql<{
          readonly target: string
        }>`SELECT target FROM config_documents WHERE substr(target, 1, ${prefix.length}) = ${prefix} ORDER BY target`

        return rows.map(row => row.target.slice(prefix.length))
      }).pipe(Effect.catchTag('SqlError', failure({ scope: 'profile', name: '*', project: where.project }, 'read'))),
    remove: target =>
      Effect.gen(function* () {
        yield* sql`DELETE FROM config_documents WHERE target = ${ConfigStores.keyOf(target)}`
        yield* PubSub.publish(written, target)
      }).pipe(Effect.mapError(failure(target, 'write'))),
    exclusive: editing.withPermits(1),
  }
  return store
}).pipe(Effect.withSpan('config store open', { attributes: { store: 'sqlite' } }))

/** `ConfigStore` over the `config_documents` table of the given `SqlClient` (migrated on open). */
export const sqliteConfigStore = Layer.effect(ConfigStore, makeSqliteConfigStore)
