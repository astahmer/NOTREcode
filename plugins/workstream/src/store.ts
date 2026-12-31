import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { WorkstreamFailure } from './contracts.ts'
import { boardCacheMigration } from './board-cache.ts'
import { WorkstreamHistory } from './history.ts'

/**
 * Which work nodes a thread works on: one row per (thread, node) and where it was resolved. The node's title, kind and
 * path are read from the work item itself, never copied here.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-workstream-thread-links',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE workstream_thread_links (
          thread_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          path TEXT NOT NULL,
          linked_at INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          PRIMARY KEY (thread_id, node_id)
        )`,
      ),
    ),
  },
  {
    // The repository each link was resolved in, so a thread's card reads that repository and no other.
    id: '002-workstream-thread-link-root',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE workstream_thread_links ADD COLUMN root TEXT NOT NULL DEFAULT ''`),
    ),
  },
  WorkstreamHistory.migration,
  WorkstreamHistory.cacheMigration,
  boardCacheMigration,
  {
    id: '006-workstream-advice',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.andThen(
          sql`CREATE TABLE workstream_advice (fingerprint TEXT PRIMARY KEY, day INTEGER NOT NULL)`,
          sql`CREATE INDEX workstream_advice_day ON workstream_advice (day)`,
        ),
      ),
    ),
  },
  {
    // The work files are the one place a node's title, kind and path are read from; a link keeps only which node it is.
    // migration-guard-allow: one row per thread–work-item link, 56 rows on the owner's busy installation (2026-12-31), so dropping three columns rewrites it once in milliseconds
    id: '007-workstream-thread-link-copy',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.andThen(
          sql`ALTER TABLE workstream_thread_links DROP COLUMN kind`,
          Effect.andThen(sql`ALTER TABLE workstream_thread_links DROP COLUMN title`, sql`ALTER TABLE workstream_thread_links DROP COLUMN path`),
        ),
      ),
    ),
  },
]

const Row = Schema.Struct({ id: Schema.String, root: Schema.String, linkedAt: Schema.Number })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeThreadRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ threadId: Schema.String })))
const decodeAllRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ threadId: Schema.String, nodeId: Schema.String, root: Schema.String, linkedAt: Schema.Number })),
)

const storageFailure = (cause: { readonly message: string }) =>
  new WorkstreamFailure({
    message: `the thread's work links could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry; the stored links are unchanged.',
  })

export const makeLinkStore = (sql: SqlClient.SqlClient) => {
  const list = (threadId: string) =>
    sql`SELECT node_id AS id, root, linked_at AS "linkedAt" FROM workstream_thread_links WHERE thread_id = ${threadId} ORDER BY seq`.pipe(
      Effect.flatMap(decodeRows),
      Effect.mapError(storageFailure),
    )
  const link = (threadId: string, root: string, nodes: ReadonlyArray<{ readonly id: string; readonly linkedAt: number }>) =>
    sql
      .withTransaction(
        Effect.forEach(
          nodes,
          node =>
            sql`INSERT INTO workstream_thread_links (thread_id, node_id, linked_at, root, seq)
              VALUES (${threadId}, ${node.id}, ${node.linkedAt}, ${root},
                      (SELECT COALESCE(MAX(seq), 0) + 1 FROM workstream_thread_links WHERE thread_id = ${threadId}))
              ON CONFLICT (thread_id, node_id) DO NOTHING`,
        ),
      )
      .pipe(Effect.asVoid, Effect.mapError(storageFailure))
  const unlink = (threadId: string, ids: ReadonlyArray<string>) =>
    sql`DELETE FROM workstream_thread_links WHERE thread_id = ${threadId} AND ${sql.in('node_id', ids)}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))
  const threadsOf = (nodeId: string) =>
    sql`SELECT DISTINCT thread_id AS "threadId" FROM workstream_thread_links WHERE node_id = ${nodeId} ORDER BY thread_id`.pipe(
      Effect.flatMap(decodeThreadRows),
      Effect.map(rows => rows.map(row => row.threadId)),
      Effect.mapError(storageFailure),
    )
  /** Every (thread, node) link, in one read: the board joins them onto its rows. */
  const all = () =>
    sql`SELECT thread_id AS "threadId", node_id AS "nodeId", root, linked_at AS "linkedAt" FROM workstream_thread_links ORDER BY thread_id, seq`.pipe(
      Effect.flatMap(decodeAllRows),
      Effect.mapError(storageFailure),
    )
  return { list, link, unlink, threadsOf, all }
}
