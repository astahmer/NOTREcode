import { ContentHash } from '@notrecode/kernel/hash'
import type { Migration } from '@notrecode/storage'
import { Effect, Option, Result, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Doc } from 'yjs'
import { composerDraftTitle, DraftInputInvalid, DraftLimitReached, DraftNotFound, DraftStorageFailure, type DraftSummary, DraftTooLarge } from './contracts.ts'
import { type DraftCoauthor, DraftCoauthors } from './coauthors.ts'
import { type DraftCrdt, DraftDocuments } from './document.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Drafts in SQLite, following `@notrecode/storage`: one migration set owned by this plugin, WAL and a busy timeout
 * so several processes on one home share it.
 *
 * Three tables hold one draft: `draft_documents` (metadata, the log head and the compaction watermark),
 * `draft_snapshots` (the compacted state, one row per draft) and `draft_updates` (the bounded re-read window of CRDT
 * updates). The log is not a history: it exists so a watcher can resume, so it is folded into the snapshot and pruned
 * once it passes `maxLogUpdates`.
 *
 * Base64 is stored as TEXT rather than BLOB: the three SQLite drivers (`node`, `bun`, Durable Objects) disagree on binary
 * values, and a draft is small enough that the 33 % overhead costs nothing next to a portable contract.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-drafts',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE draft_documents (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            thread TEXT,
            message TEXT,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            characters INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            compacted_through INTEGER NOT NULL
          )`,
          sql`CREATE INDEX draft_documents_by_updated ON draft_documents (updated_at DESC)`,
          sql`CREATE INDEX draft_documents_by_thread ON draft_documents (thread)`,
          sql`CREATE TABLE draft_snapshots (
            draft_id TEXT PRIMARY KEY,
            seq INTEGER NOT NULL,
            state TEXT NOT NULL
          )`,
          sql`CREATE TABLE draft_updates (
            draft_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            update_bytes TEXT NOT NULL,
            at INTEGER NOT NULL,
            PRIMARY KEY (draft_id, seq)
          )`,
        ]),
      ),
    ),
  },
  {
    id: '002-drafts-composer',
    // One draft per thread and purpose (today the composer): the unique index makes two concurrent opens converge on one
    // row instead of racing a read-then-insert. Named drafts keep `purpose` NULL and are not constrained.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE draft_documents ADD COLUMN purpose TEXT`,
          sql`CREATE UNIQUE INDEX draft_documents_thread_purpose ON draft_documents (thread, purpose) WHERE purpose IS NOT NULL`,
        ]),
      ),
    ),
  },
  {
    id: '003-drafts-owner',
    // A draft an operation owns (a space page body) carries its owner and the scope that owns it, so `drafts.list` stays
    // the list of named drafts, `maxDrafts` bounds only those, and a guard can decide an edit on `project` alone.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE draft_documents ADD COLUMN owner TEXT`,
          sql`ALTER TABLE draft_documents ADD COLUMN project TEXT`,
          sql`CREATE INDEX draft_documents_by_owner ON draft_documents (owner)`,
        ]),
      ),
    ),
  },
  {
    id: '004-drafts-claims',
    // One send per revision of a shared composer (multiplayer M9): the primary key makes the first claim win across every
    // process on the home. A claim matters for seconds, so rows older than `claimRetentionMillis` are pruned on write.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE draft_claims (
          draft_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          digest TEXT NOT NULL,
          claimed_by TEXT NOT NULL,
          at INTEGER NOT NULL,
          PRIMARY KEY (draft_id, seq, digest)
        )`,
      ),
    ),
  },
  {
    id: '005-drafts-writers-m41',
    // Who typed in a shared composer (multiplayer M41, D109): each Yjs client id, by the participant whose update first
    // brought it, so a claim can name the people whose words the sent text still holds. The claim keeps them until the
    // claimer's `messages.send` takes them, once.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE draft_writers (
            draft_id TEXT NOT NULL,
            client INTEGER NOT NULL,
            participant TEXT NOT NULL,
            kind TEXT NOT NULL,
            installation TEXT,
            PRIMARY KEY (draft_id, client)
          )`,
          sql`ALTER TABLE draft_claims ADD COLUMN coauthors TEXT`,
        ]),
      ),
    ),
  },
  {
    id: '006-drafts-kept',
    // One person's unsent text per thread, for all their devices (`kept-store.ts`). The row outlives its text, so a
    // device that was away learns that the words were sent.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE draft_kept (
          participant TEXT NOT NULL,
          installation TEXT NOT NULL,
          thread TEXT NOT NULL,
          text TEXT NOT NULL,
          seq INTEGER NOT NULL,
          write_id TEXT,
          emptied TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (participant, installation, thread)
        )`,
      ),
    ),
  },
]

/** How long a claimed revision is remembered: a double press or a simultaneous Send lands within seconds. */
const claimRetentionMillis = 10 * 60 * 1000

/** A short fingerprint of the claimed text (FNV-1a and the length): a revision is its position and its text. */
const digestOf = (text: string) => `${String(text.length)}:${ContentHash.short(text)}`

const ClaimRow = Schema.Struct({ claimed_by: Schema.String, at: Schema.Number })
const decodeClaims = Schema.decodeUnknownEffect(Schema.Array(ClaimRow))

const WriterRow = Schema.Struct({ client: Schema.Number, participant: Schema.String, kind: Schema.String, installation: Schema.NullOr(Schema.String) })
const decodeWriters = Schema.decodeUnknownEffect(Schema.Array(WriterRow))
const decodeTaken = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ claim: Schema.Number, coauthors: Schema.NullOr(Schema.String) })))
const decodeCoauthorsJson = Schema.decodeUnknownOption(Schema.fromJsonString(DraftCoauthors))

/** The bounds one plugin instance runs with; each is a config field, `plugin.ts` supplies the defaults. */
export interface DraftBounds {
  readonly maxCharacters: number
  readonly maxLogUpdates: number
  readonly maxDrafts: number
  readonly maxUpdateBytes: number
  readonly maxCachedDocuments: number
}

const DraftRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  thread: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  owner: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  created_by: Schema.String,
  created_at: Schema.Number,
  updated_at: Schema.Number,
  characters: Schema.Number,
  seq: Schema.Number,
  compacted_through: Schema.Number,
})
type DraftRow = typeof DraftRow.Type

const SnapshotRow = Schema.Struct({ seq: Schema.Number, state: Schema.String })
const UpdateRow = Schema.Struct({ seq: Schema.Number, update_base64: Schema.String })
const CountRow = Schema.Struct({ count: Schema.Number })
const HeadRow = Schema.Struct({ seq: Schema.Number, compacted_through: Schema.Number })
const RemovedRow = Schema.Struct({ seq: Schema.Number })

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(DraftRow))
const decodeSnapshots = Schema.decodeUnknownEffect(Schema.Array(SnapshotRow))
const decodeUpdates = Schema.decodeUnknownEffect(Schema.Array(UpdateRow))
const decodeCounts = Schema.decodeUnknownEffect(Schema.Array(CountRow))
const decodeHeads = Schema.decodeUnknownEffect(Schema.Array(HeadRow))
const decodeRemoved = Schema.decodeUnknownEffect(Schema.Array(RemovedRow))
const decodeInserted = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))

const failStorage = (cause: { readonly message: string }) => Effect.fail(storageFailure(cause))

export const storageFailure = (cause: { readonly message: string }) =>
  new DraftStorageFailure({
    message: `the drafts could not be read or written: ${cause.message}`,
    hint: 'check that the SQLite database file is writable and not locked by another process, then retry; the stored drafts are unchanged',
  })

const notFound = (draftId: string) => new DraftNotFound({ draftId, hint: 'list the drafts with drafts.list; a removed draft has to be created again' })

const storageCorrupt = () =>
  new DraftStorageFailure({
    message: 'a stored draft snapshot or update is not valid CRDT data',
    hint: 'read the readable drafts with drafts.get, then remove and recreate the affected draft; the log for it is unusable',
  })

const toSummary = (row: DraftRow): DraftSummary => ({
  id: row.id,
  title: row.title,
  thread: row.thread,
  message: row.message,
  owner: row.owner,
  project: row.project,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  characters: row.characters,
  seq: row.seq,
  compactedThrough: row.compacted_through,
})

/** What the in-process document cache holds: a materialized CRDT document at one log position. */
interface Cached {
  readonly doc: Doc
  readonly seq: number
  readonly compactedThrough: number
}

/** A `LIKE` pattern that matches the search literally: a caller's `%` or `_` is one character, not a wildcard. */
const likePatternOf = (search: string): string => `%${search.toLowerCase().replace(/[%_\\]/g, character => `\\${character}`)}%`

export const makeStore = (options: { readonly sql: SqlClient.SqlClient; readonly bounds: DraftBounds }) => {
  const { sql, bounds } = options
  /** Materialized documents, most recently used last. Bounded by `maxCachedDocuments`. */
  const cache = new Map<string, Cached>()

  const remember = (id: string, entry: Cached) => {
    cache.delete(id)
    cache.set(id, entry)
    while (cache.size > bounds.maxCachedDocuments) {
      const oldest = cache.keys().next()
      if (oldest.done === true) return
      cache.delete(oldest.value)
    }
  }

  const readRow = (id: string) =>
    sql`SELECT id, title, thread, message, owner, project, created_by, created_at, updated_at, characters, seq, compacted_through
        FROM draft_documents WHERE id = ${id}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.map(rows => rows[0]),
      Effect.mapError(storageFailure),
    )

  const readSnapshot = (id: string) =>
    sql`SELECT seq, state FROM draft_snapshots WHERE draft_id = ${id}`.pipe(
      Effect.flatMap(decodeSnapshots),
      Effect.map(rows => rows[0]),
      Effect.mapError(storageFailure),
    )

  /** The log rows from after `after` up to `through` (inclusive), oldest first. */
  const readUpdates = (id: string, after: number, through: number) =>
    sql`SELECT seq, update_bytes AS update_base64 FROM draft_updates WHERE draft_id = ${id} AND seq > ${after} AND seq <= ${through} ORDER BY seq ASC`.pipe(
      Effect.flatMap(decodeUpdates),
      Effect.mapError(storageFailure),
    )

  /**
   * The document at `row.seq`: the snapshot plus every log row after it. The cache only answers when it is exactly at the
   * position and compaction watermark the row names, so another process's write is never papered over.
   */
  const documentAt = (row: DraftRow, crdt: DraftCrdt): Effect.Effect<Doc, DraftStorageFailure> =>
    Effect.gen(function* () {
      const cached = cache.get(row.id)
      if (cached !== undefined && cached.seq === row.seq && cached.compactedThrough === row.compacted_through) return cached.doc
      const snapshot = yield* readSnapshot(row.id)
      const doc = crdt.empty()
      if (snapshot !== undefined) {
        const restored = crdt.apply(doc, snapshot.state)
        if (Result.isFailure(restored)) {
          doc.destroy()
          return yield* Effect.fail(storageCorrupt())
        }
      }
      const updates = yield* readUpdates(row.id, snapshot?.seq ?? 0, row.seq)
      for (const entry of updates) {
        const applied = crdt.apply(doc, entry.update_base64)
        if (Result.isFailure(applied)) {
          doc.destroy()
          return yield* Effect.fail(storageCorrupt())
        }
      }

      return doc
    })

  const writeSnapshot = (id: string, seq: number, state: string) =>
    sql`INSERT INTO draft_snapshots (draft_id, seq, state) VALUES (${id}, ${seq}, ${state})
        ON CONFLICT (draft_id) DO UPDATE SET seq = excluded.seq, state = excluded.state`.pipe(Effect.mapError(storageFailure))

  /** The draft and its document; the document may be the cached one, so callers only read from it. */
  const documentFor = (row: DraftRow, crdt: DraftCrdt): Effect.Effect<{ readonly summary: DraftSummary; readonly doc: Doc }, DraftStorageFailure> =>
    Effect.map(documentAt(row, crdt), doc => ({ doc, summary: toSummary(row) }))

  /**
   * The people other than `by` whose words the draft's body holds at revision `seq` and the claimed `text` holds too, in
   * the order they first typed in it. The claimed revision, not the latest: the sending page empties its field as Send is
   * pressed, and that edit can reach the server before the claim does. A revision the log no longer holds reads from the
   * snapshot after it. A writer counts only when one stretch they typed stands in `text` (review of M41): the claimer
   * names the revision and the text, so without it any words could be sent "with" whoever once typed there. The sender's
   * own keys the server has not seen yet mostly add around another's stretch, so it still stands in the text. Best effort: a
   * claim decides one send per revision, so a document it cannot read names nobody rather than refusing it.
   */
  const coauthorsIn = (row: DraftRow, seq: number, by: string, text: string): Effect.Effect<ReadonlyArray<DraftCoauthor>> =>
    Effect.gen(function* () {
      const crdt = yield* DraftDocuments.load()
      const at = { ...row, seq: Math.min(Math.max(seq, 0), row.seq) }
      const doc = yield* documentAt(at, crdt)
      const typed = new Set(
        [...crdt.textRuns(doc)].flatMap(([client, runs]) => (runs.some(run => run.trim() !== '' && text.includes(run.trim())) ? [client] : [])),
      )
      // A document built for an earlier revision is this read's own; the latest one may be the cache's.
      if (cache.get(row.id)?.doc !== doc) doc.destroy()
      if (typed.size === 0) return []
      const writers = yield* sql`SELECT client, participant, kind, installation FROM draft_writers WHERE draft_id = ${row.id} ORDER BY rowid`.pipe(
        Effect.flatMap(decodeWriters),
        Effect.mapError(storageFailure),
      )
      const people = new Map<string, DraftCoauthor>()
      for (const writer of writers) {
        const key = `${writer.participant}\u0000${writer.installation ?? ''}`
        if (!typed.has(writer.client) || writer.participant === by || people.has(key)) continue
        people.set(
          key,
          writer.installation === null
            ? { id: writer.participant, kind: writer.kind }
            : { id: writer.participant, kind: writer.kind, installation: writer.installation },
        )
      }

      return [...people.values()]
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<DraftCoauthor> => []))

  /**
   * Refuses an update that writes under a Yjs client another person is recorded for (M43). The client id is the
   * sender's to pick, and the words of a client are credited to whoever first wrote under it (M41), so without this a
   * crafted update could file its words under someone else's client and send them "with" that person. Runs before the
   * update is applied, inside its transaction, so a refused one changes nothing.
   */
  const requireOwnClients = (options: { readonly id: string; readonly writer: DraftCoauthor; readonly clients: ReadonlyArray<number> }) =>
    Effect.gen(function* () {
      if (options.clients.length === 0) return
      const writers = yield* sql`SELECT client, participant, kind, installation FROM draft_writers
          WHERE draft_id = ${options.id} AND ${sql.in('client', options.clients)}`.pipe(Effect.flatMap(decodeWriters), Effect.mapError(storageFailure))
      const other = writers.find(row => row.participant !== options.writer.id || (row.installation ?? null) !== (options.writer.installation ?? null))
      if (other === undefined) return
      return yield* Effect.fail(
        new DraftInputInvalid({
          message: `the update writes under Yjs client ${other.client}, which another participant writes under in this draft`,
          hint: 'send only the deltas your own document produces (`doc.on("update")` with a local origin); reload the draft to get a fresh client id',
        }),
      )
    })

  const forget = (id: string) => {
    const cached = cache.get(id)
    if (cached === undefined) return
    cache.delete(id)
    cached.doc.destroy()
  }

  return {
    /** One draft's metadata and CRDT document, materialized from the snapshot and the log. */
    get: (id: string): Effect.Effect<{ readonly summary: DraftSummary; readonly doc: Doc }, DraftNotFound | DraftStorageFailure> =>
      Effect.gen(function* () {
        const row = yield* readRow(id)
        if (row === undefined) return yield* Effect.fail(notFound(id))
        return yield* documentFor(row, yield* DraftDocuments.load())
      }),

    /**
     * Most recently edited first; `search` matches the title or the id, case-insensitively. Owned drafts are left out: the
     * operation that owns one indexes it itself, and a person's list would only be noise.
     */
    list: (input: {
      readonly search?: string | undefined
      readonly thread?: string | undefined
      readonly limit: number
    }): Effect.Effect<ReadonlyArray<DraftSummary>, DraftStorageFailure> => {
      const pattern = input.search === undefined ? null : likePatternOf(input.search)
      const thread = input.thread ?? null
      return sql`SELECT id, title, thread, message, owner, project, created_by, created_at, updated_at, characters, seq, compacted_through
        FROM draft_documents
        WHERE (${pattern} IS NULL OR lower(title) LIKE ${pattern} ESCAPE '\\' OR lower(id) LIKE ${pattern} ESCAPE '\\')
          AND (${thread} IS NULL OR thread = ${thread})
          AND purpose IS NULL
          AND owner IS NULL
        ORDER BY updated_at DESC, id ASC
        LIMIT ${input.limit}`.pipe(
        Effect.flatMap(decodeRows),
        Effect.map(rows => rows.map(toSummary)),
        Effect.mapError(storageFailure),
      )
    },

    /** Creates the document, its revision-zero snapshot and its metadata row in one transaction. */
    create: (input: {
      readonly title?: string | undefined
      readonly text?: string | undefined
      readonly thread?: string | undefined
      readonly message?: string | undefined
      readonly owner?: string | undefined
      readonly project?: string | undefined
      readonly createdBy: string
      readonly at: number
    }): Effect.Effect<{ readonly summary: DraftSummary; readonly state: string }, DraftTooLarge | DraftLimitReached | DraftStorageFailure> =>
      Effect.gen(function* () {
        const text = input.text ?? ''
        if (text.length > bounds.maxCharacters)
          return yield* Effect.fail(
            new DraftTooLarge({
              characters: text.length,
              limit: bounds.maxCharacters,
              hint: `start the draft under ${bounds.maxCharacters} characters (plugins.builtin.drafts.config.maxCharacters) and edit it with drafts.update`,
            }),
          )
        const title = input.title ?? DraftDocuments.titleFromText(text)
        const id = WallClock.randomId()
        const crdt = yield* DraftDocuments.load()
        const doc = crdt.of({ text, title })
        const state = crdt.state(doc)
        doc.destroy()
        return yield* Effect.gen(function* () {
          const counts = yield* sql`SELECT COUNT(*) AS count FROM draft_documents WHERE owner IS NULL`.pipe(
            Effect.flatMap(decodeCounts),
            Effect.mapError(storageFailure),
          )
          const drafts = counts[0]?.count ?? 0
          if (drafts >= bounds.maxDrafts)
            return yield* Effect.fail(
              new DraftLimitReached({
                drafts,
                limit: bounds.maxDrafts,
                hint: 'remove a draft with drafts.remove (confirm: true), or raise plugins.builtin.drafts.config.maxDrafts',
              }),
            )
          yield* sql`INSERT INTO draft_documents (id, title, thread, message, owner, project, created_by, created_at, updated_at, characters, seq, compacted_through)
            VALUES (${id}, ${title}, ${input.thread ?? null}, ${input.message ?? null}, ${input.owner ?? null}, ${input.project ?? null}, ${input.createdBy}, ${input.at}, ${input.at}, ${text.length}, 0, 0)`
          yield* writeSnapshot(id, 0, state)

          return {
            summary: {
              id,
              title,
              thread: input.thread ?? null,
              message: input.message ?? null,
              owner: input.owner ?? null,
              project: input.project ?? null,
              createdBy: input.createdBy,
              createdAt: input.at,
              updatedAt: input.at,
              characters: text.length,
              seq: 0,
              compactedThrough: 0,
            } satisfies DraftSummary,
            state,
          }
        }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage))
      }),

    /**
     * The thread's one draft for a purpose, creating it on the first call. `INSERT … ON CONFLICT DO NOTHING` then
     * `SELECT` is what makes two concurrent opens converge: the unique index picks the winner, both callers read its row.
     */
    openForThread: (input: {
      readonly thread: string
      readonly purpose: string
      readonly createdBy: string
      readonly at: number
    }): Effect.Effect<{ readonly summary: DraftSummary; readonly text: string; readonly state: string; readonly created: boolean }, DraftStorageFailure> =>
      Effect.gen(function* () {
        const crdt = yield* DraftDocuments.load()
        return yield* Effect.gen(function* () {
          const id = WallClock.randomId()
          const inserted =
            yield* sql`INSERT INTO draft_documents (id, title, thread, message, created_by, created_at, updated_at, characters, seq, compacted_through, purpose)
            VALUES (${id}, ${composerDraftTitle}, ${input.thread}, ${null}, ${input.createdBy}, ${input.at}, ${input.at}, 0, 0, 0, ${input.purpose})
            ON CONFLICT DO NOTHING
            RETURNING id`.pipe(Effect.flatMap(decodeInserted), Effect.mapError(storageFailure))
          const rows = yield* sql`SELECT id, title, thread, message, owner, project, created_by, created_at, updated_at, characters, seq, compacted_through
            FROM draft_documents WHERE thread = ${input.thread} AND purpose = ${input.purpose}`.pipe(
            Effect.flatMap(decodeRows),
            Effect.mapError(storageFailure),
          )
          const row = rows[0]
          if (row === undefined)
            return yield* Effect.fail(
              new DraftStorageFailure({
                message: `the ${input.purpose} draft of ${input.thread} could not be created or read back`,
                hint: 'check that the SQLite database file is writable and not locked by another process, then retry',
              }),
            )
          if (inserted.length > 0) {
            const doc = crdt.of({ text: '', title: composerDraftTitle })
            const state = crdt.state(doc)
            doc.destroy()
            yield* writeSnapshot(row.id, 0, state)
            return { summary: toSummary(row), text: '', state, created: true }
          }
          const current = yield* documentFor(row, crdt)

          return { summary: current.summary, text: crdt.text(current.doc), state: crdt.state(current.doc), created: false }
        }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage))
      }),

    /**
     * Appends one CRDT update. The first statement of the transaction allocates the next log position, so two processes
     * never assign the same seq; the merge is the CRDT's, this never compares edits. Once the log passes
     * `maxLogUpdates` the merged state replaces it and the folded rows are dropped.
     */
    applyUpdate: (input: {
      readonly id: string
      readonly update: string
      readonly at: number
      /** Who sent it: credited with each Yjs client the update brings for the first time. */
      readonly writer?: DraftCoauthor | undefined
    }): Effect.Effect<
      { readonly summary: DraftSummary; readonly seq: number; readonly compacted: number },
      DraftNotFound | DraftInputInvalid | DraftTooLarge | DraftStorageFailure
    > =>
      Effect.gen(function* () {
        // Updates are deltas, not documents: a caller sending megabytes is not merging, it is doing something else.
        if (input.update.length > Math.ceil(bounds.maxUpdateBytes / 3) * 4 + 4)
          return yield* Effect.fail(
            new DraftInputInvalid({
              message: `the update carries more than ${bounds.maxUpdateBytes} bytes`,
              hint: 'send one `doc.on("update")` delta per call; a whole document goes through drafts.create',
            }),
          )
        const crdt = yield* DraftDocuments.load()
        return yield* Effect.gen(function* () {
          const heads = yield* sql`UPDATE draft_documents SET seq = seq + 1, updated_at = ${input.at} WHERE id = ${input.id}
            RETURNING seq, compacted_through`.pipe(Effect.flatMap(decodeHeads), Effect.mapError(storageFailure))
          const next = heads[0]
          if (next === undefined) return yield* Effect.fail(notFound(input.id))
          const row = yield* readRow(input.id)
          if (row === undefined) return yield* Effect.fail(notFound(input.id))
          const doc = yield* documentAt({ ...row, seq: next.seq - 1 }, crdt)
          if (input.writer !== undefined) yield* requireOwnClients({ id: input.id, writer: input.writer, clients: crdt.extendedClients(doc, input.update) })
          const fresh = input.writer === undefined ? [] : crdt.newClients(doc, input.update)
          const applied = crdt.apply(doc, input.update)
          if (Result.isFailure(applied)) {
            // The rejected bytes may be half-applied to the cached document: rebuild it from the store next time.
            forget(input.id)
            return yield* Effect.fail(applied.failure)
          }
          const text = crdt.text(doc)
          if (text.length > bounds.maxCharacters) {
            forget(input.id)
            return yield* Effect.fail(
              new DraftTooLarge({
                characters: text.length,
                limit: bounds.maxCharacters,
                hint: 'delete part of the draft, or raise plugins.builtin.drafts.config.maxCharacters; the rejected edit changed nothing',
              }),
            )
          }
          const title = crdt.title(doc, row.title)
          yield* sql`INSERT INTO draft_updates (draft_id, seq, update_bytes, at) VALUES (${input.id}, ${next.seq}, ${input.update}, ${input.at})`.pipe(
            Effect.mapError(storageFailure),
          )
          const writer = input.writer
          if (writer !== undefined)
            for (const client of fresh)
              yield* sql`INSERT INTO draft_writers (draft_id, client, participant, kind, installation)
                VALUES (${input.id}, ${client}, ${writer.id}, ${writer.kind}, ${writer.installation ?? null}) ON CONFLICT DO NOTHING`.pipe(
                Effect.mapError(storageFailure),
              )
          yield* sql`UPDATE draft_documents SET title = ${title}, characters = ${text.length} WHERE id = ${input.id}`.pipe(Effect.mapError(storageFailure))
          let compactedThrough = next.compacted_through
          let compacted = 0
          if (next.seq - next.compacted_through > bounds.maxLogUpdates) {
            yield* writeSnapshot(input.id, next.seq, crdt.state(doc))
            const removed = yield* sql`DELETE FROM draft_updates WHERE draft_id = ${input.id} AND seq <= ${next.seq} RETURNING seq`.pipe(
              Effect.flatMap(decodeRemoved),
              Effect.mapError(storageFailure),
            )
            compacted = removed.length
            compactedThrough = next.seq
            yield* sql`UPDATE draft_documents SET compacted_through = ${compactedThrough} WHERE id = ${input.id}`.pipe(Effect.mapError(storageFailure))
          }

          remember(input.id, { doc, seq: next.seq, compactedThrough })
          return {
            summary: toSummary({
              ...row,
              title,
              characters: text.length,
              seq: next.seq,
              compacted_through: compactedThrough,
              updated_at: input.at,
            }),
            seq: next.seq,
            compacted,
          }
        }).pipe(
          sql.withTransaction,
          Effect.catchTag('SqlError', error => Effect.sync(() => forget(input.id)).pipe(Effect.andThen(failStorage(error)))),
        )
      }),

    /** Folds the log into a snapshot now and returns the merged state. */
    snapshot: (input: {
      readonly id: string
    }): Effect.Effect<
      { readonly summary: DraftSummary; readonly text: string; readonly state: string; readonly removedUpdates: number },
      DraftNotFound | DraftStorageFailure
    > =>
      Effect.gen(function* () {
        const crdt = yield* DraftDocuments.load()
        return yield* Effect.gen(function* () {
          const row = yield* readRow(input.id)
          if (row === undefined) return yield* Effect.fail(notFound(input.id))
          const { doc } = yield* documentFor(row, crdt)
          const state = crdt.state(doc)
          const text = crdt.text(doc)
          yield* writeSnapshot(input.id, row.seq, state)
          const removed = yield* sql`DELETE FROM draft_updates WHERE draft_id = ${input.id} AND seq <= ${row.seq} RETURNING seq`.pipe(
            Effect.flatMap(decodeRemoved),
            Effect.mapError(storageFailure),
          )
          yield* sql`UPDATE draft_documents SET compacted_through = ${row.seq} WHERE id = ${input.id}`.pipe(Effect.mapError(storageFailure))

          remember(input.id, { doc, seq: row.seq, compactedThrough: row.seq })
          return { summary: { ...toSummary(row), compactedThrough: row.seq }, text, state, removedUpdates: removed.length }
        }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage))
      }),

    remove: (input: { readonly id: string }): Effect.Effect<DraftSummary, DraftNotFound | DraftStorageFailure> =>
      Effect.gen(function* () {
        return yield* Effect.gen(function* () {
          const row = yield* readRow(input.id)
          if (row === undefined) return yield* Effect.fail(notFound(input.id))
          yield* sql`DELETE FROM draft_updates WHERE draft_id = ${input.id}`.pipe(Effect.mapError(storageFailure))
          yield* sql`DELETE FROM draft_claims WHERE draft_id = ${input.id}`.pipe(Effect.mapError(storageFailure))
          yield* sql`DELETE FROM draft_writers WHERE draft_id = ${input.id}`.pipe(Effect.mapError(storageFailure))
          yield* sql`DELETE FROM draft_snapshots WHERE draft_id = ${input.id}`.pipe(Effect.mapError(storageFailure))
          yield* sql`DELETE FROM draft_documents WHERE id = ${input.id}`.pipe(Effect.mapError(storageFailure))

          forget(input.id)
          return toSummary(row)
        }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage))
      }),

    /**
     * Claims one revision for a send: the insert that lands first wins, every later one reads the winner back. An insert
     * that met an existing row returns nothing, so the winner's own second press is refused too.
     */
    claim: (input: {
      readonly id: string
      readonly seq: number
      readonly text: string
      readonly by: string
      readonly at: number
    }): Effect.Effect<{ readonly claimed: boolean; readonly by: string; readonly at: number }, DraftNotFound | DraftStorageFailure> =>
      Effect.gen(function* () {
        const row = yield* readRow(input.id)
        if (row === undefined) return yield* Effect.fail(notFound(input.id))
        const digest = digestOf(input.text)
        const people = yield* coauthorsIn(row, input.seq, input.by, input.text)
        const coauthors = people.length === 0 ? null : JSON.stringify({ people } satisfies DraftCoauthors)
        yield* sql`DELETE FROM draft_claims WHERE draft_id = ${input.id} AND at < ${input.at - claimRetentionMillis}`.pipe(Effect.mapError(storageFailure))
        const inserted = yield* sql`INSERT INTO draft_claims (draft_id, seq, digest, claimed_by, at, coauthors)
            VALUES (${input.id}, ${input.seq}, ${digest}, ${input.by}, ${input.at}, ${coauthors})
            ON CONFLICT DO NOTHING RETURNING claimed_by, at`.pipe(Effect.flatMap(decodeClaims), Effect.mapError(storageFailure))
        const won = inserted[0]
        if (won !== undefined) return { claimed: true, by: won.claimed_by, at: won.at }
        const rows = yield* sql`SELECT claimed_by, at FROM draft_claims WHERE draft_id = ${input.id} AND seq = ${input.seq} AND digest = ${digest}`.pipe(
          Effect.flatMap(decodeClaims),
          Effect.mapError(storageFailure),
        )

        const winner = rows[0]
        return winner === undefined ? { claimed: false, by: '', at: 0 } : { claimed: false, by: winner.claimed_by, at: winner.at }
      }),

    /**
     * The co-authors the caller's claim of `texts` in the thread's composer recorded, taken once: a claim names one
     * message, so the next send of the same words (a retry the claim refused, a send from elsewhere) takes none. Only a
     * claim younger than `claimRetentionMillis` counts, the window a page has between the claim and its send.
     */
    takeCoauthors: (input: {
      readonly thread: string
      readonly by: string
      readonly texts: ReadonlyArray<string>
      readonly at: number
    }): Effect.Effect<ReadonlyArray<DraftCoauthor>, DraftStorageFailure> =>
      Effect.gen(function* () {
        if (input.texts.length === 0) return []
        const digests = input.texts.map(digestOf)
        const found = yield* sql`SELECT claim.rowid AS claim, claim.coauthors AS coauthors
            FROM draft_claims AS claim JOIN draft_documents AS draft ON draft.id = claim.draft_id
            WHERE draft.thread = ${input.thread} AND draft.purpose = 'composer' AND claim.claimed_by = ${input.by}
              AND claim.coauthors IS NOT NULL AND claim.at >= ${input.at - claimRetentionMillis} AND claim.digest IN ${sql.in(digests)}
            ORDER BY claim.at DESC LIMIT 1`.pipe(Effect.flatMap(decodeTaken), Effect.mapError(storageFailure))
        const claim = found[0]
        if (claim === undefined) return []
        // Taken only by the send whose update cleared it: two sends racing on one claim, one of them records the people.
        const cleared = yield* sql`UPDATE draft_claims SET coauthors = NULL WHERE rowid = ${claim.claim} AND coauthors IS NOT NULL RETURNING rowid`.pipe(
          Effect.mapError(storageFailure),
        )
        const json = cleared.length === 0 ? null : claim.coauthors

        return json === null ? [] : Option.match(decodeCoauthorsJson(json), { onNone: () => [], onSome: found => found.people })
      }),

    /** Log rows after `cursor`, for a watcher catching up from the store rather than from bus payloads. */
    updatesAfter: (input: { readonly id: string; readonly cursor: number; readonly limit: number }) =>
      sql`SELECT seq, update_bytes AS update_base64 FROM draft_updates WHERE draft_id = ${input.id} AND seq > ${input.cursor} ORDER BY seq ASC LIMIT ${input.limit}`.pipe(
        Effect.flatMap(decodeUpdates),
        Effect.mapError(storageFailure),
      ),

    /** The draft's position, or undefined once it is removed. */
    head: (id: string): Effect.Effect<{ readonly seq: number; readonly compactedThrough: number } | undefined, DraftStorageFailure> =>
      Effect.map(readRow(id), row => (row === undefined ? undefined : { seq: row.seq, compactedThrough: row.compacted_through })),

    /** Drops every cached document, so a reload or a test starts from what the store holds. */
    forgetAll: () => {
      for (const id of Array.from(cache.keys())) forget(id)
    },

    /** Exposed for tests: how many log rows one draft holds right now. */
    logRows: (id: string): Effect.Effect<number, DraftStorageFailure> =>
      sql`SELECT COUNT(*) AS count FROM draft_updates WHERE draft_id = ${id}`.pipe(
        Effect.flatMap(decodeCounts),
        Effect.map(rows => rows[0]?.count ?? 0),
        Effect.mapError(storageFailure),
      ),
  }
}

export type DraftStore = ReturnType<typeof makeStore>
