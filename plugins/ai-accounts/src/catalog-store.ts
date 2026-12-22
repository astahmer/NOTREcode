import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import type { Migration } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { CatalogReading } from './cli-catalog.ts'

/**
 * The last model catalog each CLI profile answered, so a plugin reload or a server restart keeps the models a read
 * discovered instead of going back to the ids this plugin keeps (`maintained-models.ts`) until someone reads the CLI again.
 *
 * Only a `discovered` reading is stored: a kept or configured list belongs to the build and the settings running now.
 */

export const catalogMigrations: ReadonlyArray<Migration> = [
  {
    id: '015-ai-accounts-catalogs',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE TABLE ai_accounts_catalogs (
        account_id TEXT PRIMARY KEY REFERENCES ai_accounts (id) ON DELETE CASCADE,
        reading TEXT NOT NULL,
        read_at INTEGER NOT NULL
      )`,
    ),
  },
]

const StoredReading = Schema.fromJsonString(
  Schema.Struct({
    ids: Schema.Array(Schema.String),
    aliases: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    efforts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(ReasoningEffort))),
    state: Schema.Literal('discovered'),
    detail: Schema.String,
  }),
)
const decodeReading = Schema.decodeUnknownOption(StoredReading)
const encodeReading = Schema.encodeEffect(StoredReading)

export interface StoredCatalog {
  readonly accountId: string
  readonly kind: string
  readonly reading: CatalogReading
  readonly at: number
}

export const makeCatalogStore = (sql: SqlClient.SqlClient) => ({
  /** Every stored catalog; a row another version wrote in a shape this one does not know reads as no row. */
  all: sql<{ readonly account_id: string; readonly kind: string; readonly reading: string; readonly read_at: number }>`
    SELECT c.account_id, a.kind, c.reading, c.read_at FROM ai_accounts_catalogs c JOIN ai_accounts a ON a.id = c.account_id`.pipe(
    Effect.map(rows =>
      rows.flatMap(row =>
        Option.toArray(
          Option.map(decodeReading(row.reading), (reading): StoredCatalog => ({ accountId: row.account_id, kind: row.kind, reading, at: row.read_at })),
        ),
      ),
    ),
  ),
  /** Records what a profile's CLI listed; any other reading leaves the last discovered one in place. */
  put: (input: { readonly accountId: string; readonly reading: CatalogReading; readonly at: number }) => {
    const { ids, aliases, efforts, state, detail } = input.reading
    if (state !== 'discovered') return Effect.void
    return Effect.flatMap(
      encodeReading({ ids, state, detail, ...(aliases === undefined ? {} : { aliases }), ...(efforts === undefined ? {} : { efforts }) }),
      json => sql`INSERT INTO ai_accounts_catalogs (account_id, reading, read_at) VALUES (${input.accountId}, ${json}, ${input.at})
        ON CONFLICT (account_id) DO UPDATE SET reading = excluded.reading, read_at = excluded.read_at`,
    ).pipe(Effect.asVoid)
  },
})
