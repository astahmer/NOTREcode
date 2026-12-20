import type { Migration } from '@notrecode/storage'
import { participantKinds } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Comment, type CommentAnchor, type CommentAuthor, CommentStorageFailure, anchorKinds } from './contracts.ts'

/**
 * The comments in this plugin's own SQLite table, apart from the thread's messages: the agent loop reads messages, so it
 * never reads a comment. Nothing is deleted: resolving sets a column, and reopening clears it; an edit keeps the words
 * it replaced in `comment_edits` (history is kept, not rewritten).
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-comments',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE comments (
            id TEXT PRIMARY KEY,
            thread TEXT NOT NULL,
            anchor_kind TEXT NOT NULL,
            anchor_id TEXT NOT NULL,
            excerpt TEXT NOT NULL,
            parent TEXT,
            author TEXT NOT NULL,
            text TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            resolved_at INTEGER,
            resolved_by TEXT
          )`,
          sql`CREATE INDEX comments_by_thread ON comments (thread, created_at)`,
        ]),
      ),
    ),
  },
  {
    // M13: the digest of the anchored content, so a line edited since reads Outdated. Older rows keep '' (unknown).
    id: '002-anchor-rev',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE comments ADD COLUMN rev TEXT NOT NULL DEFAULT ''`)),
  },
  {
    // An author edits a comment: it reads edited, and each earlier version of its words stays in its own row.
    id: '003-edits',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE comments ADD COLUMN edited_at INTEGER`,
          sql`CREATE TABLE comment_edits (
            comment TEXT NOT NULL,
            thread TEXT NOT NULL,
            text TEXT NOT NULL,
            replaced_at INTEGER NOT NULL
          )`,
          sql`CREATE INDEX comment_edits_by_comment ON comment_edits (comment, replaced_at)`,
        ]),
      ),
    ),
  },
]

const Author = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(participantKinds),
  installation: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
})
const AuthorJson = Schema.fromJsonString(Author)

const CommentRow = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  anchor_kind: Schema.Literals(anchorKinds),
  anchor_id: Schema.String,
  excerpt: Schema.String,
  rev: Schema.String,
  parent: Schema.NullOr(Schema.String),
  author: AuthorJson,
  text: Schema.String,
  created_at: Schema.Number,
  edited_at: Schema.NullOr(Schema.Number),
  resolved_at: Schema.NullOr(Schema.Number),
  resolved_by: Schema.NullOr(AuthorJson),
})

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(CommentRow))
const encodeAuthor = Schema.encodeEffect(AuthorJson)

const storageFailure = (cause: { readonly message: string }) =>
  new CommentStorageFailure({
    message: `the comments could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry; the comments are unchanged.',
  })

/** A stored comment, without its anchor's state: that is worked out on each read, against the content as it is now. */
export type StoredComment = Omit<Comment, 'anchorState'>

const toComment = (row: typeof CommentRow.Type): StoredComment => ({
  id: row.id,
  thread: row.thread,
  anchor: { kind: row.anchor_kind, id: row.anchor_id, excerpt: row.excerpt, rev: row.rev } satisfies CommentAnchor,
  parent: row.parent,
  author: row.author,
  text: row.text,
  createdAt: row.created_at,
  editedAt: row.edited_at,
  resolvedAt: row.resolved_at,
  resolvedBy: row.resolved_by,
})

export const makeStore = (sql: SqlClient.SqlClient) => ({
  /** One thread's comments, oldest first. */
  list: (thread: string): Effect.Effect<ReadonlyArray<StoredComment>, CommentStorageFailure> =>
    sql`SELECT id, thread, anchor_kind, anchor_id, excerpt, rev, parent, author, text, created_at, edited_at, resolved_at, resolved_by
        FROM comments WHERE thread = ${thread} ORDER BY created_at ASC, id ASC`.pipe(
      Effect.flatMap(decodeRows),
      Effect.map(rows => rows.map(toComment)),
      Effect.mapError(storageFailure),
    ),

  insert: (comment: StoredComment): Effect.Effect<void, CommentStorageFailure> =>
    Effect.gen(function* () {
      const author = yield* encodeAuthor(comment.author)
      yield* sql`INSERT INTO comments (id, thread, anchor_kind, anchor_id, excerpt, rev, parent, author, text, created_at)
        VALUES (${comment.id}, ${comment.thread}, ${comment.anchor.kind}, ${comment.anchor.id}, ${comment.anchor.excerpt}, ${comment.anchor.rev}, ${comment.parent},
                ${author}, ${comment.text}, ${comment.createdAt})`
    }).pipe(Effect.mapError(storageFailure)),

  /** Gives a comment new words, keeping the words it had in `comment_edits`, both in one transaction. */
  edit: (input: { readonly thread: string; readonly id: string; readonly text: string; readonly at: number }): Effect.Effect<void, CommentStorageFailure> =>
    sql
      .withTransaction(
        Effect.all([
          sql`INSERT INTO comment_edits (comment, thread, text, replaced_at)
            SELECT id, thread, text, ${input.at} FROM comments WHERE id = ${input.id} AND thread = ${input.thread}`,
          sql`UPDATE comments SET text = ${input.text}, edited_at = ${input.at} WHERE id = ${input.id} AND thread = ${input.thread}`,
        ]),
      )
      .pipe(Effect.asVoid, Effect.mapError(storageFailure)),

  /** Sets or clears a discussion's resolution on its first comment. */
  resolve: (input: {
    readonly thread: string
    readonly id: string
    readonly resolved: { readonly at: number; readonly by: CommentAuthor } | null
  }): Effect.Effect<void, CommentStorageFailure> =>
    Effect.gen(function* () {
      const by = input.resolved === null ? null : yield* encodeAuthor(input.resolved.by)
      yield* sql`UPDATE comments SET resolved_at = ${input.resolved?.at ?? null}, resolved_by = ${by}
        WHERE id = ${input.id} AND thread = ${input.thread} AND parent IS NULL`
    }).pipe(Effect.mapError(storageFailure)),
})

export type CommentStore = ReturnType<typeof makeStore>
