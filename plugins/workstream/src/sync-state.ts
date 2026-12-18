import type { Migration } from '@notrecode/storage'
import { makeSyncStore, SyncStore } from '@notrecode/outside-sync/store'
import { SqlClient } from 'effect/sql'

/**
 * The sync state of the workstream consumer, kept on the shared sync engine (plans/work/workstream-backends.md B4,
 * packages/outside-sync/README.md): links with the agreed value of every compared field, the outbox of frozen
 * writes, the proposals waiting on a person, and the scanned commit.
 *
 * The tables carry the `workstream` prefix and run inside this plugin's own `migrate`, so no two consumers share a row.
 * One binding is one tracker instance: its id names the repository and the tracker's immutable scope, so a renamed team
 * key or a moved board never becomes a second binding.
 */

const syncStateMigrations = SyncStore.migrations({ prefix: 'workstream' })

/** The plugin's own migrations plus the engine's state tables under its prefix. */
export const migrationsWithSyncState = (migrations: ReadonlyArray<Migration>): ReadonlyArray<Migration> => [...migrations, ...syncStateMigrations]

/** One binding's state on the kernel's SQLite. The caller maps the engine's failures to its own. */
export const openSyncState = (input: { readonly sql: SqlClient.SqlClient; readonly backend: string }) =>
  makeSyncStore({ sql: input.sql, prefix: 'workstream', binding: input.backend })

export type WorkstreamSyncState = ReturnType<typeof openSyncState>
