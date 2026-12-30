import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { PolicyRule, PolicyStorageFailure } from './contracts.ts'

/** Saved rules. The DSH plugin kept them in its settings namespace; here they are this plugin's own table. */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-policies-rules',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE policies_rules (
          name TEXT PRIMARY KEY,
          tool TEXT NOT NULL,
          match TEXT NOT NULL,
          reason TEXT NOT NULL,
          enabled INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      ),
    ),
  },
  {
    id: '002-policies-effect',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE policies_rules ADD COLUMN effect TEXT NOT NULL DEFAULT 'deny'`),
    ),
  },
]

const Row = Schema.Struct({
  name: Schema.String,
  tool: Schema.String,
  match: Schema.String,
  reason: Schema.String,
  enabled: Schema.Number,
  effect: Schema.String,
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
/** Stored rows go through the contract, so a hand-edited row cannot enter the rule set. */
const decodeRules = Schema.decodeUnknownEffect(Schema.Array(PolicyRule))

const storageFailure = (cause: { readonly message: string }) =>
  new PolicyStorageFailure({
    message: `the saved policies could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry; deny policies from settings still apply.',
  })

export const makeRuleStore = (sql: SqlClient.SqlClient) => {
  const all = sql`SELECT name, tool, match, reason, enabled, effect FROM policies_rules ORDER BY name`.pipe(
    Effect.flatMap(decodeRows),
    Effect.flatMap(rows =>
      decodeRules(
        rows.map(row => ({
          name: row.name,
          tool: row.tool,
          match: row.match,
          reason: row.reason,
          enabled: row.enabled === 1,
          effect: row.effect,
        })),
      ),
    ),
    Effect.mapError(storageFailure),
  )
  const put = (rule: PolicyRule, now: number) =>
    sql`INSERT INTO policies_rules (name, tool, match, reason, enabled, effect, updated_at)
        VALUES (${rule.name}, ${rule.tool}, ${rule.match}, ${rule.reason}, ${rule.enabled ? 1 : 0}, ${rule.effect}, ${now})
        ON CONFLICT (name) DO UPDATE SET tool = excluded.tool, match = excluded.match, reason = excluded.reason,
          enabled = excluded.enabled, effect = excluded.effect, updated_at = excluded.updated_at`.pipe(
      Effect.asVoid,
      Effect.mapError(storageFailure),
    )
  const remove = (name: string) =>
    sql`DELETE FROM policies_rules WHERE name = ${name} RETURNING name`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(storageFailure),
    )
  return { all, put, remove }
}
