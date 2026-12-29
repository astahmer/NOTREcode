/**
 * An Effect `SqlClient` over an in-memory SQLite database for tests of the plugin's SQL (the thread link store and its
 * migrations). NOTREcode hands a plugin its `SqlClient` on its one SQLite database; this is the same Node SQLite
 * driver (`@effect/sql-sqlite-node`) the host uses, opened on `:memory:`. Test-only: the files the host loads (the
 * import graph of src/plugin.ts) never import it.
 */
import { SqliteClient } from '@effect/sql-sqlite-node'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

/** A fresh, empty in-memory database as the `SqlClient` service, closed with the layer. */
export const layerInMemorySqlClient: Layer.Layer<SqlClient.SqlClient> = Layer.orDie(SqliteClient.layer({ filename: ':memory:' }))

/** Run one raw statement against the `SqlClient` in a built layer, for test setup outside an SQL effect. */
export const testSqlExecutor = (services: Context.Context<SqlClient.SqlClient>) => {
  const sql = Context.get(services, SqlClient.SqlClient)
  return (statement: string, params: ReadonlyArray<unknown> = []): Effect.Effect<void, unknown> => Effect.asVoid(sql.unsafe(statement, params))
}
