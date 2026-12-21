import { type Migration, migrate } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Envelope, EnvelopesFailure, Review, ReviewsFailure } from './contracts.ts'

export const reviewMigrations: ReadonlyArray<Migration> = [
  {
    id: '001-reviews',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE reviews (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          undelivered INTEGER NOT NULL DEFAULT 0,
          reviewer_thread TEXT,
          doc TEXT NOT NULL
        )`,
        Effect.andThen(
          sql`CREATE INDEX reviews_thread ON reviews (thread_id, created_at)`,
          Effect.andThen(sql`CREATE INDEX reviews_status ON reviews (status, created_at)`, sql`CREATE INDEX reviews_reviewer ON reviews (reviewer_thread)`),
        ),
      ),
    ),
  },
  {
    id: '002-thread-comments',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE thread_comments (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          delivered INTEGER NOT NULL DEFAULT 0,
          doc TEXT NOT NULL
        )`,
        sql`CREATE INDEX thread_comments_thread ON thread_comments (thread_id, created_at, delivered)`,
      ),
    ),
  },
  {
    id: '003-viewed-files',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE TABLE viewed_files (
          thread_id TEXT NOT NULL,
          path TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          viewed_by TEXT NOT NULL,
          viewed_at INTEGER NOT NULL,
          PRIMARY KEY (thread_id, path)
        )`,
    ),
  },
  {
    // Comments on a thread's change set are annotation drafts now (plans/09-decisions.md, one system for line comments).
    id: '004-drop-thread-comments',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`DROP TABLE IF EXISTS thread_comments`)),
  },
  {
    // A Viewed mark is keyed by the hash of the file's hunks (the code viewer's slice 4 names it so); the stored values
    // already are that hash, so the marks keep their meaning under the new name.
    // migration-guard-allow: viewed_files holds one row per viewed file per thread; the column rename keeps every mark
    id: '005-viewed-hunk-hash',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE viewed_files RENAME COLUMN fingerprint TO hunk_hash`)),
  },
]

const envelopeMigrations: ReadonlyArray<Migration> = [
  {
    id: '001-envelopes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE envelopes (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          revoked_at INTEGER,
          doc TEXT NOT NULL
        )`,
        sql`CREATE INDEX envelopes_thread ON envelopes (thread_id, created_at)`,
      ),
    ),
  },
]

const ReviewJson = Schema.fromJsonString(Review)
const decodeReview = Schema.decodeUnknownEffect(ReviewJson)
const encodeReview = Schema.encodeEffect(ReviewJson)
const ViewedRows = Schema.Array(Schema.Struct({ path: Schema.String, hunk_hash: Schema.String }))
const decodeViewedRows = Schema.decodeUnknownEffect(ViewedRows)
const Docs = Schema.Array(Schema.Struct({ doc: Schema.String }))
const decodeDocs = Schema.decodeUnknownEffect(Docs)

/** What `store.list` narrows reviews by: every field but `limit` is set only when the caller asked for it. */
export type ReviewListFilter = {
  readonly status?: string
  readonly threadId?: string
  readonly runId?: string
  readonly reviewerThread?: string
  readonly limit: number
}

const reviewsFailure = (what: string) => (cause: unknown) =>
  new ReviewsFailure({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database (`notre status`), then retry.' })

export const makeReviewStore = Effect.gen(function* () {
  yield* migrate({ plugin: 'reviews', migrations: reviewMigrations })
  const sql = yield* SqlClient.SqlClient
  const undeliveredOf = (review: Review) => review.comments.filter(comment => !comment.delivered).length

  const save = (review: Review) =>
    Effect.flatMap(
      encodeReview(review),
      doc => sql`INSERT INTO reviews (id, run_id, thread_id, status, created_at, undelivered, reviewer_thread, doc)
        VALUES (${review.id}, ${review.runId}, ${review.threadId}, ${review.status}, ${review.createdAt}, ${undeliveredOf(review)}, ${review.reviewer?.threadId ?? null}, ${doc})
        ON CONFLICT (id) DO UPDATE SET status = excluded.status, undelivered = excluded.undelivered, reviewer_thread = excluded.reviewer_thread, doc = excluded.doc`,
    ).pipe(Effect.asVoid, Effect.mapError(reviewsFailure('write review')))

  const docsOf = (rows: ReadonlyArray<unknown>) => Effect.flatMap(decodeDocs(rows), docs => Effect.forEach(docs, row => decodeReview(row.doc)))

  const find = (id: string) =>
    Effect.flatMap(sql`SELECT doc FROM reviews WHERE id = ${id}`, docsOf).pipe(
      Effect.map(reviews => Option.fromUndefinedOr(reviews[0])),
      Effect.mapError(reviewsFailure('read review')),
    )

  const list = (filter: ReviewListFilter) =>
    Effect.flatMap(
      sql`SELECT doc FROM reviews WHERE 1 = 1
        ${filter.status === undefined ? sql`` : sql`AND status = ${filter.status}`}
        ${filter.threadId === undefined ? sql`` : sql`AND thread_id = ${filter.threadId}`}
        ${filter.runId === undefined ? sql`` : sql`AND run_id = ${filter.runId}`}
        ${filter.reviewerThread === undefined ? sql`` : sql`AND reviewer_thread = ${filter.reviewerThread}`}
        ORDER BY created_at DESC, id DESC LIMIT ${filter.limit}`,
      docsOf,
    ).pipe(Effect.mapError(reviewsFailure('list reviews')))

  /** Reviews of a thread that hold comments the agent has not received yet. */
  const withUndelivered = (threadId: string) =>
    Effect.flatMap(sql`SELECT doc FROM reviews WHERE thread_id = ${threadId} AND undelivered > 0 ORDER BY created_at`, docsOf).pipe(
      Effect.mapError(reviewsFailure('read review comments')),
    )

  /** Read-modify-write in one transaction, so two decisions on one review never both apply. */
  const update = <E>(id: string, change: (review: Review) => Effect.Effect<Review, E>) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const found = yield* find(id)
          if (Option.isNone(found)) return Option.none<Review>()
          const next = yield* change(found.value)
          yield* save(next)

          return Option.some(next)
        }),
      )
      .pipe(Effect.catchTag('SqlError', error => Effect.fail(reviewsFailure('update review')(error))))

  /** The version of each file of a thread's change set its Viewed mark was set on, by path. */
  const viewedFiles = (threadId: string) =>
    Effect.flatMap(sql`SELECT path, hunk_hash FROM viewed_files WHERE thread_id = ${threadId}`, decodeViewedRows).pipe(
      Effect.map(rows => new Map(rows.map(row => [row.path, row.hunk_hash]))),
      Effect.mapError(reviewsFailure('read viewed files')),
    )

  /** Sets (or clears) the Viewed mark of each file at the version it names, in one transaction. */
  const markViewed = (input: {
    readonly threadId: string
    readonly files: ReadonlyArray<{ readonly path: string; readonly hunkHash: string }>
    readonly viewed: boolean
    readonly by: string
    readonly at: number
  }) =>
    sql
      .withTransaction(
        Effect.forEach(
          input.files,
          file =>
            input.viewed
              ? sql`INSERT INTO viewed_files (thread_id, path, hunk_hash, viewed_by, viewed_at)
                  VALUES (${input.threadId}, ${file.path}, ${file.hunkHash}, ${input.by}, ${input.at})
                  ON CONFLICT (thread_id, path) DO UPDATE SET hunk_hash = excluded.hunk_hash, viewed_by = excluded.viewed_by, viewed_at = excluded.viewed_at`
              : sql`DELETE FROM viewed_files WHERE thread_id = ${input.threadId} AND path = ${file.path}`,
          { discard: true },
        ),
      )
      .pipe(Effect.mapError(reviewsFailure('mark viewed files')))

  return {
    save,
    find,
    list,
    withUndelivered,
    update,
    viewedFiles,
    markViewed,
  }
})

/** What `store.list` narrows envelopes by: both fields are set only when the caller asked for them. */
export type EnvelopeListFilter = { readonly threadId?: string; readonly activeAt?: number }

const EnvelopeJson = Schema.fromJsonString(Envelope)
const decodeEnvelope = Schema.decodeUnknownEffect(EnvelopeJson)
const encodeEnvelope = Schema.encodeEffect(EnvelopeJson)

const envelopesFailure = (what: string) => (cause: unknown) =>
  new EnvelopesFailure({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database (`notre status`), then retry.' })

export const makeEnvelopeStore = Effect.gen(function* () {
  yield* migrate({ plugin: 'envelopes', migrations: envelopeMigrations })
  const sql = yield* SqlClient.SqlClient
  const docsOf = (rows: ReadonlyArray<unknown>) => Effect.flatMap(decodeDocs(rows), docs => Effect.forEach(docs, row => decodeEnvelope(row.doc)))

  const save = (envelope: Envelope) =>
    Effect.flatMap(
      encodeEnvelope(envelope),
      doc => sql`INSERT INTO envelopes (id, thread_id, run_id, created_at, expires_at, revoked_at, doc)
        VALUES (${envelope.id}, ${envelope.threadId}, ${envelope.runId}, ${envelope.createdAt}, ${envelope.expiresAt}, ${envelope.revokedAt}, ${doc})
        ON CONFLICT (id) DO UPDATE SET revoked_at = excluded.revoked_at, doc = excluded.doc`,
    ).pipe(Effect.asVoid, Effect.mapError(envelopesFailure('write envelope')))

  const find = (id: string) =>
    Effect.flatMap(sql`SELECT doc FROM envelopes WHERE id = ${id}`, docsOf).pipe(
      Effect.map(envelopes => Option.fromUndefinedOr(envelopes[0])),
      Effect.mapError(envelopesFailure('read envelope')),
    )

  const list = (filter: EnvelopeListFilter) =>
    Effect.flatMap(
      sql`SELECT doc FROM envelopes WHERE 1 = 1
        ${filter.threadId === undefined ? sql`` : sql`AND thread_id = ${filter.threadId}`}
        ${filter.activeAt === undefined ? sql`` : sql`AND revoked_at IS NULL AND expires_at > ${filter.activeAt}`}
        ORDER BY created_at DESC, id DESC LIMIT 200`,
      docsOf,
    ).pipe(Effect.mapError(envelopesFailure('list envelopes')))

  const update = <E>(id: string, change: (envelope: Envelope) => Effect.Effect<Envelope, E>) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const found = yield* find(id)
          if (Option.isNone(found)) return Option.none<Envelope>()
          const next = yield* change(found.value)
          yield* save(next)

          return Option.some(next)
        }),
      )
      .pipe(Effect.catchTag('SqlError', error => Effect.fail(envelopesFailure('update envelope')(error))))

  return { save, find, list, update }
})
