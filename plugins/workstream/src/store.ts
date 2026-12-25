import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { LinkRelation, ThreadNode, WorkstreamFailure } from './contracts.ts'
import { boardCacheMigration } from './board-cache.ts'
import { WorkstreamHistory } from './history.ts'

/**
 * Which work nodes a thread is linked to, and how (`LinkRelation`): one row per (thread, node), with the node's kind, title and file as they were when
 * it was linked, so the thread's card reads without opening the repository.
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
    // Whether the thread works on the node or the node was only written there; every link made before this one is work.
    id: '006-workstream-thread-link-relation',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE workstream_thread_links ADD COLUMN relation TEXT NOT NULL DEFAULT 'worked-on'`),
    ),
  },
]

const Row = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  path: Schema.String,
  linkedAt: Schema.Number,
  relation: Schema.String,
})
const decodeNodes = Schema.decodeUnknownEffect(Schema.Array(ThreadNode))
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeThreadRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ threadId: Schema.String, relation: LinkRelation })))
const decodeAllRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ threadId: Schema.String, nodeId: Schema.String, root: Schema.String, linkedAt: Schema.Number, relation: LinkRelation })),
)

const storageFailure = (cause: { readonly message: string }) =>
  new WorkstreamFailure({
    message: `the thread's work links could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry; the stored links are unchanged.',
  })

export const makeLinkStore = (sql: SqlClient.SqlClient) => {
  const list = (threadId: string) =>
    sql`SELECT node_id AS id, kind, title, path, linked_at AS "linkedAt", relation FROM workstream_thread_links WHERE thread_id = ${threadId} ORDER BY seq`.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(decodeNodes),
      Effect.mapError(storageFailure),
    )
  /** One link per (thread, node): a second one turns "written in" into "worked on" and never the reverse, so it is never doubled. */
  const link = (threadId: string, root: string, nodes: ReadonlyArray<typeof ThreadNode.Type>) =>
    sql
      .withTransaction(
        Effect.forEach(
          nodes,
          node =>
            sql`INSERT INTO workstream_thread_links (thread_id, node_id, kind, title, path, linked_at, root, relation, seq)
              VALUES (${threadId}, ${node.id}, ${node.kind}, ${node.title}, ${node.path}, ${node.linkedAt}, ${root}, ${node.relation},
                      (SELECT COALESCE(MAX(seq), 0) + 1 FROM workstream_thread_links WHERE thread_id = ${threadId}))
              ON CONFLICT (thread_id, node_id) DO UPDATE SET relation = excluded.relation WHERE excluded.relation = 'worked-on'`,
        ),
      )
      .pipe(Effect.asVoid, Effect.mapError(storageFailure))
  const unlink = (threadId: string, ids: ReadonlyArray<string>) =>
    sql`DELETE FROM workstream_thread_links WHERE thread_id = ${threadId} AND ${sql.in('node_id', ids)}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))
  const threadsOf = (nodeId: string) =>
    sql`SELECT thread_id AS "threadId", relation FROM workstream_thread_links WHERE node_id = ${nodeId} ORDER BY thread_id`.pipe(
      Effect.flatMap(decodeThreadRows),
      Effect.mapError(storageFailure),
    )
  /** Every (thread, node) link, in one read: the board joins them onto its rows. */
  const all = () =>
    sql`SELECT thread_id AS "threadId", node_id AS "nodeId", root, linked_at AS "linkedAt", relation FROM workstream_thread_links ORDER BY thread_id, seq`.pipe(
      Effect.flatMap(decodeAllRows),
      Effect.mapError(storageFailure),
    )
  return { list, link, unlink, threadsOf, all }
}
