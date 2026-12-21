import type { AnyOperation } from '@notrecode/kernel/operation'
import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ToolCatalog } from './catalog.ts'
import { McpStorageFailure, type StandingApproval } from './contracts/servers.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** Every SQL failure of this plugin's stores: the driver's message, then the one thing a person can check. */
export class SqlFailure {
  static readonly of = (error: { readonly message: string }) =>
    new McpStorageFailure({ message: `${error.message}; check the database file and its permissions` })
}

/** One stored row, as SQLite hands it back: the client's participant id, the pattern, and who granted it when. */
interface ApprovalRow {
  readonly id: string
  readonly client: string
  readonly operations: string
  readonly granted_by: string
  readonly granted_at: number
}

const approval = (row: ApprovalRow): StandingApproval => ({
  id: row.id,
  client: row.client,
  operations: row.operations,
  grantedBy: row.granted_by,
  grantedAt: row.granted_at,
})

/**
 * A standing approval is stored rather than configured: a person lists the rows and revokes one by id, which a setting
 * (keyed by name, with nothing to hand back) cannot do. `UNIQUE (client, operations)` makes granting the same pattern
 * twice one row: the second grant says who granted it and when, never a duplicate that a revoke would miss.
 */
export const standingApprovalMigration: Migration = {
  id: '002-standing-approvals',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    sql`CREATE TABLE IF NOT EXISTS mcp_standing_approvals (id TEXT PRIMARY KEY, client TEXT NOT NULL, operations TEXT NOT NULL, granted_by TEXT NOT NULL,
        granted_at INTEGER NOT NULL, UNIQUE (client, operations))`.pipe(Effect.asVoid),
  ),
}

/**
 * What a standing approval may name: an operation id (`threads.create`) or a prefix pattern (`threads.*`), the language
 * `ToolCatalog.matchesToolPattern` selects with — never a bare `*`, which would name every operation at once.
 */
export const validPattern = /^[A-Za-z][\w-]*(?:\.[\w-]+)*(?:\.\*)?$/u

/**
 * Whether an operation is destructive by its own input: a `true`-only field (`confirm: true`, `unredacted: true`) is the
 * opt-in a person gives per call, so an operation that takes one is never one a standing approval runs unasked. Every
 * such field counts, whatever its role (D171): a plain opt-in such as `unredacted` is as much a person's call as the
 * confirm, and only the CLI's `--yes` tells them apart.
 */
export const confirmsInput = (operation: AnyOperation) =>
  // Loaded on the first covered call, not at boot: every command that boots this plugin (`notre status` among them) would
  // otherwise load the generated-command field reader with it.
  Effect.map(
    Effect.promise(() => import('@notrecode/runtime-contracts/schema-fields')),
    ({ optInsOf }) => {
      const document = Schema.toJsonSchemaDocument(operation.input)
      return optInsOf({ ...document.schema, $defs: document.definitions }).length > 0
    },
  )

/** The standing approvals table: what one MCP client may run unasked, until a person revokes it. */
export const makeStandingApprovals = (sql: SqlClient.SqlClient) => ({
  /** Store (or refresh) the approval of one pattern for one client, answering the row it now names. */
  grant: (input: { readonly client: string; readonly operations: string; readonly by: string }) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO mcp_standing_approvals (id, client, operations, granted_by, granted_at)
          VALUES (${`sa_${WallClock.randomId()}`}, ${input.client}, ${input.operations}, ${input.by}, ${WallClock.currentTimeMillis()})
          ON CONFLICT (client, operations) DO UPDATE SET granted_by = excluded.granted_by, granted_at = excluded.granted_at`
      const rows = yield* sql<ApprovalRow>`SELECT id, client, operations, granted_by, granted_at FROM mcp_standing_approvals
          WHERE client = ${input.client} AND operations = ${input.operations}`

      const row = rows[0]
      return row === undefined
        ? yield* SqlFailure.of({ message: `the grant of ${input.operations} to ${input.client} was written but could not be read back` })
        : approval(row)
    }).pipe(Effect.mapError(SqlFailure.of), Effect.withSpan('mcp standing approvals grant')),
  /** Every row, oldest grant first, of one client when `client` is given. */
  list: (input: { readonly client?: string }) =>
    (input.client === undefined
      ? sql<ApprovalRow>`SELECT id, client, operations, granted_by, granted_at FROM mcp_standing_approvals ORDER BY granted_at, id`
      : sql<ApprovalRow>`SELECT id, client, operations, granted_by, granted_at FROM mcp_standing_approvals WHERE client = ${input.client}
          ORDER BY granted_at, id`
    ).pipe(
      Effect.map(rows => rows.map(approval)),
      Effect.mapError(SqlFailure.of),
    ),
  /** Drop one row by id: the client asks again before the mutations it covered. */
  revoke: (id: string) =>
    sql`DELETE FROM mcp_standing_approvals WHERE id = ${id}`.pipe(
      Effect.flatMap(() => sql<{ readonly changes: number }>`SELECT changes() AS changes`),
      Effect.map(rows => (rows[0]?.changes ?? 0) > 0),
      Effect.mapError(SqlFailure.of),
    ),
  /** The first approval of that client whose pattern selects `operation`: `undefined` when the client asks. */
  covering: (input: { readonly client: string; readonly operation: string }) =>
    sql<ApprovalRow>`SELECT id, client, operations, granted_by, granted_at FROM mcp_standing_approvals WHERE client = ${input.client}
        ORDER BY granted_at, id`.pipe(
      Effect.map(rows => rows.map(approval).find(row => ToolCatalog.matchesToolPattern(row.operations, input.operation))),
      Effect.mapError(SqlFailure.of),
    ),
})

export type StandingApprovals = ReturnType<typeof makeStandingApprovals>
