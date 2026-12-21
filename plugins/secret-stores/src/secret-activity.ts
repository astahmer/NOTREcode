import { type Migration, migrate } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001_secret_activity',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Times only: no value, no length, no caller. A null created_at is an alias first seen resolving from the environment.
      yield* sql`CREATE TABLE secret_activity (
        alias TEXT PRIMARY KEY,
        created_at INTEGER,
        updated_at INTEGER,
        last_used_at INTEGER
      )`
    }),
  },
]

const ActivityRow = Schema.Struct({
  alias: Schema.String,
  createdAt: Schema.NullOr(Schema.Number),
  updatedAt: Schema.NullOr(Schema.Number),
  lastUsedAt: Schema.NullOr(Schema.Number),
})
export type SecretActivity = typeof ActivityRow.Type

/**
 * A model call resolves its key on every turn: the last-used time is written at most once a minute per alias, so a
 * busy server pays one small write a minute, not one per call.
 */
const usedGranularityMillis = 60_000

/**
 * When each alias was stored, replaced and last resolved, for Settings › Secrets and the secret picker (Doppler's and
 * GitHub's "Last updated", AWS Secrets Manager's "Last retrieved"). Owned by the secrets plugin, in the installation's
 * SQL store.
 */
export const makeSecretActivity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'secrets', migrations })

  const lastWritten = new Map<string, number>()
  const findAll = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ActivityRow,
    execute: () => sql`SELECT alias, created_at AS "createdAt", updated_at AS "updatedAt", last_used_at AS "lastUsedAt" FROM secret_activity`,
  })
  return {
    // The times are a convenience: a store that cannot be read or written never fails a listing, a set or a resolve.
    all: findAll(undefined).pipe(
      Effect.map(rows => new Map(rows.map(row => [row.alias, row]))),
      Effect.orElseSucceed(() => new Map<string, SecretActivity>()),
    ),
    stored: (alias: string) =>
      Effect.flatMap(Clock.currentTimeMillis, now =>
        Effect.ignore(sql`INSERT INTO secret_activity (alias, created_at, updated_at) VALUES (${alias}, ${now}, ${now})
          ON CONFLICT (alias) DO UPDATE SET created_at = COALESCE(secret_activity.created_at, excluded.created_at), updated_at = excluded.updated_at`),
      ),
    used: (alias: string) =>
      Effect.flatMap(Clock.currentTimeMillis, now => {
        const previous = lastWritten.get(alias)
        if (previous !== undefined && now - previous < usedGranularityMillis) return Effect.void
        lastWritten.set(alias, now)
        return Effect.ignore(
          sql`INSERT INTO secret_activity (alias, last_used_at) VALUES (${alias}, ${now})
            ON CONFLICT (alias) DO UPDATE SET last_used_at = excluded.last_used_at`,
        )
      }),
    removed: (alias: string) =>
      Effect.sync(() => lastWritten.delete(alias)).pipe(Effect.andThen(Effect.ignore(sql`DELETE FROM secret_activity WHERE alias = ${alias}`))),
  }
})
