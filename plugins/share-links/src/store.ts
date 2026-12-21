import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ShareCreator, ShareLink, ShareLinkInclude, ShareLinkMode, ShareLinkScope, ShareLinksFailure } from './contracts.ts'

/**
 * One row per link. The token lives only as its SHA-256 hex: a reader of the database cannot turn a hash back into a
 * link, and `shareLinks.list` never selects it. A snapshot link keeps its redacted, clipped entries as JSON so the page
 * cannot change after it was created; revoking clears them.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-share-links',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE share_links (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          thread_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          "include" TEXT NOT NULL,
          passphrase_hash TEXT,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          revoked_at INTEGER,
          views INTEGER NOT NULL DEFAULT 0,
          last_viewed_at INTEGER,
          snapshot TEXT
        )`,
      ),
    ),
  },
  {
    id: '002-share-links-by-thread',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE INDEX share_links_by_thread ON share_links (thread_id, created_at DESC)`),
    ),
  },
  {
    // What a published page shows: `scope` is the JSON `ShareLinkScope` (NULL on older rows, read as the whole thread);
    // `label` replaces the page's "Shared read-only" line (a summary names its editor). Nothing older changes meaning.
    id: '003-share-links-scope',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE share_links ADD COLUMN scope TEXT`
        yield* sql`ALTER TABLE share_links ADD COLUMN label TEXT`
      }),
    ),
  },
]

const Row = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.String,
  mode: ShareLinkMode,
  include: ShareLinkInclude,
  passphrase_hash: Schema.NullOr(Schema.String),
  created_by: Schema.String,
  created_at: Schema.Int,
  expires_at: Schema.NullOr(Schema.Int),
  revoked_at: Schema.NullOr(Schema.Int),
  views: Schema.Int,
  last_viewed_at: Schema.NullOr(Schema.Int),
  snapshot: Schema.NullOr(Schema.String),
  scope: Schema.NullOr(Schema.String),
  label: Schema.NullOr(Schema.String),
})
type Row = typeof Row.Type

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeCreator = Schema.decodeUnknownEffect(Schema.fromJsonString(ShareCreator))
const encodeCreator = Schema.encodeEffect(Schema.fromJsonString(ShareCreator))
const decodeScope = Schema.decodeUnknownEffect(Schema.fromJsonString(ShareLinkScope))
const encodeScope = Schema.encodeEffect(Schema.fromJsonString(ShareLinkScope))
const wholeThread: ShareLinkScope = { kind: 'whole' }

const storageFailure = (cause: { readonly message?: string; readonly _tag?: string }) =>
  new ShareLinksFailure({
    reason: 'storage',
    message: `the share links could not be read or written: ${cause.message ?? cause._tag ?? 'unknown error'}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

const decodeFailure = (cause: { readonly message: string }) =>
  new ShareLinksFailure({
    reason: 'storage',
    message: `a stored share link is not valid: ${cause.message}`,
    hint: 'The row was edited by hand; revoke the link and create a new one.',
  })

export interface NewShareLink {
  readonly id: string
  readonly tokenHash: string
  readonly thread: string
  readonly mode: ShareLinkMode
  readonly include: ShareLinkInclude
  readonly passphraseHash: string | null
  readonly createdBy: ShareCreator
  readonly createdAt: number
  readonly expiresAt: number | null
  readonly snapshot: string | null
  readonly scope: ShareLinkScope
  readonly label: string | null
}

/** What `shareLinks.open` needs beyond the public record: the hash to verify and the frozen entries to render. */
export interface StoredShareLink {
  readonly share: ShareLink
  readonly passphraseHash: string | null
  readonly snapshot: string | null
  readonly label: string | null
}

const shareOf = (row: Row, createdBy: ShareCreator, scope: ShareLinkScope): ShareLink => ({
  id: row.id,
  thread: row.thread_id,
  mode: row.mode,
  include: row.include,
  protected: row.passphrase_hash !== null,
  createdBy,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
  views: row.views,
  lastViewedAt: row.last_viewed_at,
  scope,
})

const decodeParts = (row: Row) =>
  Effect.all({
    createdBy: decodeCreator(row.created_by),
    scope: row.scope === null ? Effect.succeed(wholeThread) : decodeScope(row.scope),
  })

const stored = (row: Row) =>
  Effect.map(decodeParts(row), ({ createdBy, scope }): StoredShareLink => ({
    share: shareOf(row, createdBy, scope),
    passphraseHash: row.passphrase_hash,
    snapshot: row.snapshot,
    label: row.label,
  })).pipe(Effect.mapError(decodeFailure))

const publicLink = (row: Row) => Effect.map(decodeParts(row), ({ createdBy, scope }) => shareOf(row, createdBy, scope)).pipe(Effect.mapError(decodeFailure))

const selected =
  'id, thread_id, mode, "include", passphrase_hash, created_by, created_at, expires_at, revoked_at, views, last_viewed_at, snapshot, scope, label'

export const makeShareLinksStore = (sql: SqlClient.SqlClient) => {
  const columns = sql.literal(selected)
  const insert = (link: NewShareLink) =>
    Effect.gen(function* () {
      const createdBy = yield* encodeCreator(link.createdBy)
      const scope = link.scope.kind === 'whole' ? null : yield* encodeScope(link.scope)
      yield* sql`INSERT INTO share_links (id, token_hash, thread_id, mode, "include", passphrase_hash, created_by, created_at, expires_at, snapshot, scope, label)
        VALUES (${link.id}, ${link.tokenHash}, ${link.thread}, ${link.mode}, ${link.include}, ${link.passphraseHash}, ${createdBy}, ${link.createdAt}, ${link.expiresAt}, ${link.snapshot}, ${scope}, ${link.label})`
    }).pipe(Effect.mapError(storageFailure))

  const byTokenHash = (tokenHash: string) =>
    sql`SELECT ${columns} FROM share_links WHERE token_hash = ${tokenHash}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(rows => (rows[0] === undefined ? Effect.succeed(null) : stored(rows[0]))),
      Effect.mapError(storageFailure),
    )

  /** The public record of one link, `null` when no row has that id: the ownership check before a revoke. */
  const byId = (id: string) =>
    sql`SELECT ${columns} FROM share_links WHERE id = ${id}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(rows => (rows[0] === undefined ? Effect.succeed(null) : publicLink(rows[0]))),
      Effect.mapError(storageFailure),
    )

  const list = (input: { readonly thread?: string | undefined; readonly includeInactive?: boolean | undefined; readonly now: number }) =>
    Effect.gen(function* () {
      const filter = sql.and([
        ...(input.thread === undefined ? [] : [sql`thread_id = ${input.thread}`]),
        ...(input.includeInactive === true ? [] : [sql`revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${input.now})`]),
      ])
      const rows = yield* sql`SELECT ${columns} FROM share_links WHERE ${filter} ORDER BY created_at DESC, id DESC`
      const decoded = yield* decodeRows(rows)
      return yield* Effect.forEach(decoded, publicLink)
    }).pipe(Effect.mapError(storageFailure))

  const revoke = (input: { readonly id: string; readonly at: number }) =>
    Effect.gen(function* () {
      // Map at the storage calls, never over the whole body: the not-found below is a domain answer, not a SQL failure.
      const rows = yield* sql`UPDATE share_links SET revoked_at = COALESCE(revoked_at, ${input.at}), snapshot = NULL WHERE id = ${input.id}
        RETURNING ${columns}`.pipe(Effect.mapError(storageFailure))
      const decoded = yield* decodeRows(rows).pipe(Effect.mapError(storageFailure))
      const row = decoded[0]
      if (row === undefined)
        return yield* new ShareLinksFailure({
          reason: 'not-found',
          message: `no share link ${input.id}`,
          hint: 'List the links with shareLinks.list (includeInactive: true) and revoke one of those ids.',
        })
      return yield* publicLink(row)
    })

  /**
   * A reset (M61): the row keeps its id, snapshot, passphrase and views and takes a new token hash and expiry, so the old
   * token matches no row from now on. `null` when no live row has that id (unknown or revoked): the caller says which.
   */
  const rotate = (input: { readonly id: string; readonly tokenHash: string; readonly expiresAt: number | null }) =>
    Effect.gen(function* () {
      const rows = yield* sql`UPDATE share_links SET token_hash = ${input.tokenHash}, expires_at = ${input.expiresAt}
        WHERE id = ${input.id} AND revoked_at IS NULL RETURNING ${columns}`
      const decoded = yield* decodeRows(rows)

      return decoded[0] === undefined ? null : yield* publicLink(decoded[0])
    }).pipe(Effect.mapError(storageFailure))

  const countView = (input: { readonly id: string; readonly at: number }) =>
    sql`UPDATE share_links SET views = views + 1, last_viewed_at = ${input.at} WHERE id = ${input.id}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  return { insert, byTokenHash, byId, list, revoke, rotate, countView }
}
