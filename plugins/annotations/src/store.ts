import { type Migration, rewriteInBatches } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { lineHash } from './anchor.ts'
import { type Annotation, AnnotationStorageFailure } from './contracts.ts'

/**
 * The drafts in this plugin's own SQLite table, so a reload, a second device of the same person or a server restart keeps
 * them until the message that carries them is sent. DSH kept them in the composer's client state, lost on reload.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-annotation-drafts',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE annotation_drafts (
            id TEXT PRIMARY KEY,
            thread TEXT NOT NULL,
            participant TEXT NOT NULL,
            text TEXT NOT NULL,
            comment TEXT NOT NULL,
            message_id TEXT NOT NULL,
            created_at INTEGER NOT NULL
          )`,
          sql`CREATE INDEX annotation_drafts_by_owner ON annotation_drafts (thread, participant, created_at)`,
        ]),
      ),
    ),
  },
  {
    // A draft on a workspace file's lines (the Files panel's comments) names the file and the lines it quotes.
    id: '002-annotation-file-lines',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE annotation_drafts ADD COLUMN path TEXT NOT NULL DEFAULT ''`,
          sql`ALTER TABLE annotation_drafts ADD COLUMN start_line INTEGER NOT NULL DEFAULT 0`,
          sql`ALTER TABLE annotation_drafts ADD COLUMN end_line INTEGER NOT NULL DEFAULT 0`,
        ]),
      ),
    ),
  },
  {
    // A comment on a diff's deleted lines (the Review panel's) numbers them in the base.
    id: '003-annotation-side',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE annotation_drafts ADD COLUMN side TEXT NOT NULL DEFAULT 'new'`),
    ),
  },
  // A line comment keeps the revision it was written on and its line's hash, so it is found again after a rewrite
  // (slice 4 of the code viewer). The drafts already on a file's lines get the hash of the line they quote.
  rewriteInBatches({
    id: '004-annotation-anchor',
    table: 'annotation_drafts',
    prepare: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE annotation_drafts ADD COLUMN revision TEXT NOT NULL DEFAULT ''`
        yield* sql`ALTER TABLE annotation_drafts ADD COLUMN line_hash TEXT NOT NULL DEFAULT ''`
      }),
    ),
    rewrite: ({ after, upTo }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const rows = yield* sql<{
          readonly id: string
          readonly text: string
        }>`SELECT id, text FROM annotation_drafts WHERE rowid > ${after} AND rowid <= ${upTo} AND path <> ''`
        yield* Effect.forEach(rows, row => sql`UPDATE annotation_drafts SET line_hash = ${lineHash(row.text)} WHERE id = ${row.id}`, {
          discard: true,
        })
      }),
  }),
  {
    // A deleted or delivered draft's id stays known: a save still on its way when it went away cannot bring it back.
    id: '005-annotation-gone',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE annotation_drafts_gone (id TEXT PRIMARY KEY, gone_at INTEGER NOT NULL)`),
    ),
  },
]

/** How long the id of a deleted draft is remembered: far longer than a page keeps trying to save one. */
const goneKeptMillis = 30 * 24 * 60 * 60 * 1000

const DraftRow = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  comment: Schema.String,
  message_id: Schema.String,
  path: Schema.String,
  start_line: Schema.Number,
  end_line: Schema.Number,
  side: Schema.Literals(['new', 'old']),
  revision: Schema.String,
  line_hash: Schema.String,
  created_at: Schema.Number,
})

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(DraftRow))

const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread: Schema.String })))

const storageFailure = (cause: { readonly message: string }) =>
  new AnnotationStorageFailure({
    message: `the draft annotations could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry; the drafts are unchanged.',
  })

/** Whose drafts: one person on one thread. */
export interface DraftOwner {
  readonly thread: string
  readonly participant: string
}

export interface NewDraft extends DraftOwner {
  readonly id: string
  readonly text: string
  readonly comment: string
  readonly messageId: string
  readonly path: string
  readonly startLine: number
  readonly endLine: number
  readonly side: 'new' | 'old'
  readonly revision: string
  readonly createdAt: number
}

export const makeStore = (sql: SqlClient.SqlClient) => ({
  /** The owner's drafts, oldest first, numbered from 1. */
  list: (owner: DraftOwner): Effect.Effect<ReadonlyArray<Annotation>, AnnotationStorageFailure> =>
    sql`SELECT id, text, comment, message_id, path, start_line, end_line, side, revision, line_hash, created_at FROM annotation_drafts
        WHERE thread = ${owner.thread} AND participant = ${owner.participant}
        ORDER BY created_at ASC, id ASC`.pipe(
      Effect.flatMap(decodeRows),
      Effect.map(rows =>
        rows.map((row, position) => ({
          id: row.id,
          index: position + 1,
          text: row.text,
          comment: row.comment,
          messageId: row.message_id,
          path: row.path,
          startLine: row.start_line,
          endLine: row.end_line,
          side: row.side,
          revision: row.revision,
          lineHash: row.line_hash,
          createdAt: row.created_at,
        })),
      ),
      Effect.mapError(storageFailure),
    ),

  /** The threads that hold the participant's drafts `ids` names: a write that names a run, not a thread, finds them here. */
  threadsOf: (participant: string, ids: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, AnnotationStorageFailure> =>
    ids.length === 0
      ? Effect.succeed([])
      : sql`SELECT DISTINCT thread FROM annotation_drafts WHERE participant = ${participant} AND ${sql.in('id', ids)} ORDER BY thread ASC`.pipe(
          Effect.flatMap(decodeThreads),
          Effect.map(rows => rows.map(row => row.thread)),
          Effect.mapError(storageFailure),
        ),

  /** Stores a new draft, unless its id is stored already or belongs to one that was deleted or delivered. */
  insert: (draft: NewDraft): Effect.Effect<void, AnnotationStorageFailure> =>
    sql`INSERT INTO annotation_drafts (id, thread, participant, text, comment, message_id, path, start_line, end_line, side, revision, line_hash, created_at)
        SELECT ${draft.id}, ${draft.thread}, ${draft.participant}, ${draft.text}, ${draft.comment}, ${draft.messageId},
               ${draft.path}, ${draft.startLine}, ${draft.endLine}, ${draft.side}, ${draft.revision},
               ${draft.path === '' ? '' : lineHash(draft.text)}, ${draft.createdAt}
        WHERE NOT EXISTS (SELECT 1 FROM annotation_drafts_gone WHERE id = ${draft.id})
        ON CONFLICT (id) DO NOTHING`.pipe(Effect.asVoid, Effect.mapError(storageFailure)),

  /** Refuses `id` from now on, whether or not its draft arrived yet: the delete of a draft whose add is still on its way. */
  refuse: (id: string): Effect.Effect<void, AnnotationStorageFailure> =>
    Effect.flatMap(Clock.currentTimeMillis, now => sql`INSERT OR IGNORE INTO annotation_drafts_gone (id, gone_at) VALUES (${id}, ${now})`).pipe(
      Effect.asVoid,
      Effect.mapError(storageFailure),
    ),

  updateComment: (owner: DraftOwner, input: { readonly id: string; readonly comment: string }): Effect.Effect<void, AnnotationStorageFailure> =>
    sql`UPDATE annotation_drafts SET comment = ${input.comment}
        WHERE id = ${input.id} AND thread = ${owner.thread} AND participant = ${owner.participant}`.pipe(Effect.asVoid, Effect.mapError(storageFailure)),

  /** Moves every draft of the owner on their thread to `thread`, where the owner's next message there carries them. */
  move: (owner: DraftOwner, thread: string): Effect.Effect<void, AnnotationStorageFailure> =>
    sql`UPDATE annotation_drafts SET thread = ${thread}
        WHERE thread = ${owner.thread} AND participant = ${owner.participant}`.pipe(Effect.asVoid, Effect.mapError(storageFailure)),

  /** Deletes the named drafts of the owner; drafts another person or thread holds are never touched. */
  remove: (owner: DraftOwner, ids: ReadonlyArray<string>): Effect.Effect<void, AnnotationStorageFailure> =>
    ids.length === 0
      ? Effect.void
      : Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const mine = sql`thread = ${owner.thread} AND participant = ${owner.participant} AND ${sql.in('id', ids)}`
          yield* sql`INSERT OR IGNORE INTO annotation_drafts_gone (id, gone_at) SELECT id, ${now} FROM annotation_drafts WHERE ${mine}`
          yield* sql`DELETE FROM annotation_drafts WHERE ${mine}`
          yield* sql`DELETE FROM annotation_drafts_gone WHERE gone_at < ${now - goneKeptMillis}`
        }).pipe(Effect.mapError(storageFailure)),
})

export type DraftStore = ReturnType<typeof makeStore>
