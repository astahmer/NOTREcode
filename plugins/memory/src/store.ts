import type { Migration } from '@notrecode/storage'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import {
  type Note,
  NoteKind,
  type NoteStatus,
  AnyNoteScope,
  HistoryAction,
  type HistoryEntry,
  MemoryNoteNotFound,
  MemoryStorageFailure,
  Proposal,
  ProposalItem,
} from './contracts.ts'

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-memory-notes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE memory_notes (
            id TEXT PRIMARY KEY,
            scope TEXT NOT NULL,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            tags TEXT NOT NULL,
            project TEXT,
            thread TEXT,
            redactions INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
          )`,
          sql`CREATE INDEX memory_notes_by_created ON memory_notes (created_at DESC)`,
          sql`CREATE INDEX memory_notes_by_scope ON memory_notes (scope, created_at DESC)`,
        ]),
      ),
    ),
  },
  {
    // Additive and guarded: an existing database keeps its rows, and a rebuild would drop the FTS index with them.
    id: '002-memory-supersedes',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(memory_notes)`
      if (columns.some(column => column.name === 'supersedes')) return
      yield* sql`ALTER TABLE memory_notes ADD COLUMN supersedes TEXT NOT NULL DEFAULT '[]'`
    }),
  },
  {
    // A note a newer one corrects keeps its row and records the newer note's id here; null means nothing replaced it.
    id: '003-memory-superseded-by',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(memory_notes)`
      if (columns.some(column => column.name === 'superseded_by')) return
      yield* sql`ALTER TABLE memory_notes ADD COLUMN superseded_by TEXT`
    }),
  },
  {
    // Archive instead of delete: a null archived_at is an active note.
    id: '004-memory-archive',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(memory_notes)`
      if (columns.some(column => column.name === 'archived_at')) return
      yield* sql`ALTER TABLE memory_notes ADD COLUMN archived_at INTEGER`
      yield* sql`ALTER TABLE memory_notes ADD COLUMN archive_reason TEXT`
    }),
  },
  {
    // A proposal is small (at most 100 items) and read whole, so its items ride as one JSON column.
    id: '005-memory-proposals',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE IF NOT EXISTS memory_proposals (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          source TEXT NOT NULL,
          proposed_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          items TEXT NOT NULL
        )`,
      ),
    ),
  },
  {
    // A pinned note is one a person keeps whatever a purify pass finds; 0 is unpinned.
    id: '006-memory-pin',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(memory_notes)`
      if (columns.some(column => column.name === 'pinned')) return
      yield* sql`ALTER TABLE memory_notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`
    }),
  },
  {
    // Append-only and content-free: actions, actors, proposal ids and a text hash, never the text; forget deletes its rows.
    id: '007-memory-history',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE IF NOT EXISTS memory_history (
            id TEXT PRIMARY KEY,
            note_id TEXT NOT NULL,
            action TEXT NOT NULL,
            actor TEXT NOT NULL,
            proposal_id TEXT,
            text_sha256 TEXT,
            at INTEGER NOT NULL
          )`,
          sql`CREATE INDEX IF NOT EXISTS memory_history_by_note ON memory_history (note_id, at)`,
        ]),
      ),
    ),
  },
  {
    // Usage signals: a note shown in a digest or returned as a search hit counts one use and stamps its last use time.
    id: '008-memory-uses',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(memory_notes)`
      if (columns.some(column => column.name === 'uses')) return
      yield* sql`ALTER TABLE memory_notes ADD COLUMN uses INTEGER NOT NULL DEFAULT 0`
      yield* sql`ALTER TABLE memory_notes ADD COLUMN last_used_at INTEGER`
    }),
  },
  {
    // The import key: one row per imported note (source, source id → the hash first seen and the note it wrote), so a
    // rerun skips it unchanged or reports it changed upstream. `source` names the store, `dsh:<absolute database path>`.
    id: '009-memory-imports',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE IF NOT EXISTS memory_imports (
          source TEXT NOT NULL,
          source_id TEXT NOT NULL,
          source_hash TEXT NOT NULL,
          note_id TEXT NOT NULL,
          imported_at INTEGER NOT NULL,
          PRIMARY KEY (source, source_id)
        )`,
      ),
    ),
  },
  {
    // A distill item moves a note into a repository file in a thread workspace: one row per moving note, with where
    // it lands and its lease, until `memory.reconcile` archives it on main or returns it to active.
    id: '010-memory-moving',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE IF NOT EXISTS memory_moving (
          note_id TEXT PRIMARY KEY,
          repository TEXT NOT NULL,
          vcs TEXT NOT NULL,
          workspace TEXT NOT NULL,
          revision TEXT NOT NULL,
          commit_id TEXT,
          path TEXT NOT NULL,
          text TEXT NOT NULL,
          text_sha256 TEXT NOT NULL,
          lease_until INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        )`,
      ),
    ),
  },
]

const noteColumns =
  'id, scope, kind, text, tags, project, thread, redactions, supersedes, superseded_by, created_at, archived_at, archive_reason, pinned, uses, last_used_at'

const TagsJson = Schema.fromJsonString(Schema.Array(Schema.String))
const SupersedesJson = Schema.fromJsonString(Schema.Array(Schema.String))

const NoteFields = {
  id: Schema.String,
  scope: AnyNoteScope,
  kind: NoteKind,
  text: Schema.String,
  tags: TagsJson,
  project: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  redactions: Schema.Number,
  supersedes: SupersedesJson,
  superseded_by: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  archived_at: Schema.NullOr(Schema.Number),
  archive_reason: Schema.NullOr(Schema.String),
  pinned: Schema.Number,
  uses: Schema.Number,
  last_used_at: Schema.NullOr(Schema.Number),
}

const NoteRow = Schema.Struct(NoteFields)
const RankedNoteRow = Schema.Struct({ ...NoteFields, bm25: Schema.Number })

const decodeNotes = Schema.decodeUnknownEffect(Schema.Array(NoteRow))
const decodeRankedNotes = Schema.decodeUnknownEffect(Schema.Array(RankedNoteRow))
const encodeTags = Schema.encodeEffect(TagsJson)
const encodeSupersedes = Schema.encodeEffect(SupersedesJson)

const ItemsJson = Schema.fromJsonString(Schema.Array(ProposalItem))
const ProposerJson = Schema.fromJsonString(Proposal.fields.proposedBy)
const ProposalRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  source: Schema.String,
  proposed_by: ProposerJson,
  created_at: Schema.Number,
  items: ItemsJson,
})
const decodeProposals = Schema.decodeUnknownEffect(Schema.Array(ProposalRow))
const encodeItems = Schema.encodeEffect(ItemsJson)
const encodeProposer = Schema.encodeEffect(ProposerJson)

const HistoryRow = Schema.Struct({
  action: HistoryAction,
  actor: Schema.String,
  proposal_id: Schema.NullOr(Schema.String),
  text_sha256: Schema.NullOr(Schema.String),
  at: Schema.Number,
})
const decodeHistory = Schema.decodeUnknownEffect(Schema.Array(HistoryRow))

const ImportedNoteRow = Schema.Struct({
  source_id: Schema.String,
  source_hash: Schema.String,
  note_id: Schema.String,
})
const decodeImportedNotes = Schema.decodeUnknownEffect(Schema.Array(ImportedNoteRow))

const MovingRow = Schema.Struct({
  note_id: Schema.String,
  repository: Schema.String,
  vcs: Schema.Literals(['jj', 'git']),
  workspace: Schema.String,
  revision: Schema.String,
  commit_id: Schema.NullOr(Schema.String),
  path: Schema.String,
  text: Schema.String,
  text_sha256: Schema.String,
  lease_until: Schema.Number,
  created_at: Schema.Number,
})
const decodeMovingRows = Schema.decodeUnknownEffect(Schema.Array(MovingRow))

/** One moving note as `memory.apply` recorded it and `memory.reconcile` checks. */
export interface MovingNote {
  readonly noteId: string
  readonly repository: string
  readonly vcs: 'jj' | 'git'
  readonly workspace: string
  readonly revision: string
  /** Last seen commit id of the revision, the heartbeat baseline; null until first observed. */
  readonly commitId: string | null
  readonly path: string
  readonly text: string
  readonly textSha256: string
  readonly leaseUntil: number
  readonly createdAt: number
}

interface HistoryWrite {
  readonly noteId: string
  readonly action: HistoryAction
  readonly actor: string
  readonly proposalId?: string | undefined
  readonly textSha256?: string | undefined
  readonly at: number
}

const storageFailure = (cause: { readonly message: string }) =>
  new MemoryStorageFailure({
    message: `memory storage failed: ${cause.message}`,
    hint: 'check that the database file is writable and not held by another process, then retry',
  })

const failStorage = (cause: { readonly message: string }) => Effect.fail(storageFailure(cause))

const toNote = (row: typeof NoteRow.Type): Note => {
  const note: Note = {
    id: row.id,
    scope: row.scope,
    kind: row.kind,
    text: row.text,
    tags: row.tags,
    project: row.project,
    thread: row.thread,
    redactions: row.redactions,
    createdAt: row.created_at,
  }
  const withSupersedes = row.supersedes.length === 0 ? note : { ...note, supersedes: row.supersedes }
  const withSupersededBy = row.superseded_by === null ? withSupersedes : { ...withSupersedes, supersededBy: row.superseded_by }
  const withPinned = row.pinned === 0 ? withSupersededBy : { ...withSupersededBy, pinned: true }
  const withUses = row.uses === 0 ? withPinned : { ...withPinned, uses: row.uses }
  const withLastUsedAt = row.last_used_at === null ? withUses : { ...withUses, lastUsedAt: row.last_used_at }
  if (row.archived_at === null) return withLastUsedAt
  return row.archive_reason === null
    ? { ...withLastUsedAt, archivedAt: row.archived_at }
    : { ...withLastUsedAt, archivedAt: row.archived_at, archiveReason: row.archive_reason }
}

export interface NewNote {
  readonly id: string
  readonly scope: Note['scope']
  readonly kind: Note['kind']
  readonly text: string
  readonly tags: ReadonlyArray<string>
  readonly project: string | null
  readonly thread: string | null
  readonly redactions: number
  readonly createdAt: number
}

export interface SearchCandidate {
  readonly note: Note
  /** Zero-based position in the backend's ranked list. */
  readonly rank: number
}

export interface SearchOptions {
  readonly scope?: Note['scope'] | undefined
  /** Ranks this role's own notes first; the other notes stay searchable. */
  readonly role?: string | undefined
  readonly limit: number
  /** Default false: a note a newer one corrected is left out unless the caller asks for history. */
  readonly includeSuperseded?: boolean | undefined
  /** Default false: an archived note is out of retrieval unless the caller asks. */
  readonly includeArchived?: boolean | undefined
}

const escapeLike = (term: string): string => term.replace(/[\\%_]/g, match => `\\${match}`)

/**
 * Creates the standalone FTS5 index when this SQLite build has FTS5 and backfills notes the index misses. A failure
 * returns `false` (the caller searches with LIKE instead) rather than making memory unusable.
 */
export const prepareFullTextSearch = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`CREATE VIRTUAL TABLE IF NOT EXISTS memory_notes_fts USING fts5(note_id UNINDEXED, text, tags)`
    // Each write is preceded by a read: a write statement takes the database write lock even when it changes no row,
    // so a boot behind another process's transaction would wait on it for nothing (apps/cli/test/boot-behind-writer.test.ts).
    const orphaned = yield* sql`SELECT 1 FROM memory_notes_fts WHERE note_id NOT IN (SELECT id FROM memory_notes) LIMIT 1`
    if (orphaned.length > 0) yield* sql`DELETE FROM memory_notes_fts WHERE note_id NOT IN (SELECT id FROM memory_notes)`
    const missing = yield* sql`SELECT 1 FROM memory_notes WHERE id NOT IN (SELECT note_id FROM memory_notes_fts) LIMIT 1`
    if (missing.length > 0)
      yield* sql`INSERT INTO memory_notes_fts (note_id, text, tags)
        SELECT id, text, tags FROM memory_notes WHERE id NOT IN (SELECT note_id FROM memory_notes_fts)`

    return true
  }).pipe(Effect.catchTag('SqlError', () => Effect.succeed(false)))

/** SQL for the memory plugin. Errors are the contract's: storage and row-shape failures become `MemoryStorageFailure`. */
export const makeStore = (options: {
  readonly sql: SqlClient.SqlClient
  readonly fullTextSearch: boolean
  readonly sha256: (text: string) => Effect.Effect<string>
}) => {
  const sql = options.sql
  const noteFields = sql.literal(noteColumns)
  // The FTS join exposes `text` and `tags` twice, so every selected note column is qualified there.
  const rankedFields = sql.literal(
    noteColumns
      .split(', ')
      .map(column => `n.${column}`)
      .join(', '),
  )
  const scoped = (scope: Note['scope'] | undefined) => sql.and(scope === undefined ? [] : [sql`n.scope = ${scope}`])
  /** A note a newer one corrected is history: the search hides it (and so does the digest) unless the caller asks. */
  const current = (input: { readonly includeSuperseded?: boolean | undefined; readonly includeArchived?: boolean | undefined }) => [
    ...(input.includeSuperseded === true ? [] : [sql`n.superseded_by IS NULL`]),
    ...(input.includeArchived === true ? [] : [sql`n.archived_at IS NULL`]),
  ]
  const statusOf = (status: NoteStatus | undefined) =>
    status === 'all' ? [] : status === 'archived' ? [sql`n.archived_at IS NOT NULL`] : [sql`n.archived_at IS NULL`]

  const notes = (query: Effect.Effect<ReadonlyArray<unknown>, SqlError>) =>
    query.pipe(
      Effect.flatMap(decodeNotes),
      Effect.mapError(storageFailure),
      Effect.map(rows => rows.map(toNote)),
    )

  const writeIndex = (note: NewNote, tags: string) =>
    options.fullTextSearch ? sql`INSERT INTO memory_notes_fts (note_id, text, tags) VALUES (${note.id}, ${note.text}, ${tags})` : Effect.void

  const recordHistory = (entries: ReadonlyArray<HistoryWrite>) =>
    entries.length === 0
      ? Effect.void
      : Effect.forEach(
          entries,
          entry =>
            sql`INSERT INTO memory_history (id, note_id, action, actor, proposal_id, text_sha256, at)
              VALUES (${WallClock.randomId()}, ${entry.noteId}, ${entry.action}, ${entry.actor}, ${entry.proposalId ?? null}, ${entry.textSha256 ?? null}, ${entry.at})`,
          { discard: true },
        )

  return {
    fullTextSearch: options.fullTextSearch,

    insertNote: (input: {
      readonly note: NewNote
      readonly replaces: ReadonlyArray<string>
      readonly actor: string
      /** The history action the note's own row records: `note` (default) or `import`. */
      readonly historyAction?: 'note' | 'import' | undefined
      /** Set for a note imported from another store: written with the note so a rerun finds it by (source, source id). */
      readonly imported?: { readonly source: string; readonly sourceId: string; readonly sourceHash: string; readonly importedAt: number } | undefined
    }) =>
      Effect.gen(function* () {
        const { note, replaces } = input
        const tags = yield* encodeTags(note.tags).pipe(Effect.mapError(storageFailure))
        const found =
          replaces.length === 0
            ? []
            : yield* sql<{ readonly id: string; readonly text: string }>`SELECT id, text FROM memory_notes WHERE ${sql.in('id', replaces)}`
        if (replaces.length > 0) {
          const missing = replaces.find(id => !found.some(row => row.id === id))
          if (missing !== undefined)
            return yield* Effect.fail(
              new MemoryNoteNotFound({
                id: missing,
                hint: 'check the id; memory.list and memory.search list existing notes',
              }),
            )
        }
        const noteHash = yield* options.sha256(note.text)
        const replaced = yield* Effect.forEach(found, row => Effect.map(options.sha256(row.text), textSha256 => ({ id: row.id, textSha256 })))
        yield* sql`INSERT INTO memory_notes (id, scope, kind, text, tags, project, thread, redactions, created_at)
          VALUES (${note.id}, ${note.scope}, ${note.kind}, ${note.text}, ${tags}, ${note.project}, ${note.thread}, ${note.redactions}, ${note.createdAt})`
        yield* writeIndex(note, tags)
        if (input.imported !== undefined) {
          yield* sql`INSERT INTO memory_imports (source, source_id, source_hash, note_id, imported_at)
            VALUES (${input.imported.source}, ${input.imported.sourceId}, ${input.imported.sourceHash}, ${note.id}, ${input.imported.importedAt})`
        }
        // The correction lands with the correcting note: an id that turns out to be missing fails the whole transaction.
        if (replaces.length > 0) yield* sql`UPDATE memory_notes SET superseded_by = ${note.id} WHERE ${sql.in('id', replaces)}`
        yield* recordHistory([
          {
            noteId: note.id,
            action: input.historyAction ?? 'note',
            actor: input.actor,
            textSha256: noteHash,
            at: input.imported?.importedAt ?? note.createdAt,
          },
          ...replaced.map(row => ({ noteId: row.id, action: 'replace' as const, actor: input.actor, textSha256: row.textSha256, at: note.createdAt })),
        ])

        return toNote({
          id: note.id,
          scope: note.scope,
          kind: note.kind,
          text: note.text,
          tags: note.tags,
          project: note.project,
          thread: note.thread,
          redactions: note.redactions,
          supersedes: [],
          superseded_by: null,
          created_at: note.createdAt,
          archived_at: null,
          archive_reason: null,
          pinned: 0,
          uses: 0,
          last_used_at: null,
        })
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    listNotes: (
      input: SearchOptions & {
        readonly kind?: Note['kind'] | undefined
        readonly project?: string | undefined
        readonly status?: NoteStatus | undefined
      },
    ) =>
      notes(
        sql`SELECT ${noteFields} FROM memory_notes n WHERE ${sql.and([
          ...statusOf(input.status),
          ...(input.scope === undefined ? [] : [sql`n.scope = ${input.scope}`]),
          ...(input.kind === undefined ? [] : [sql`n.kind = ${input.kind}`]),
          ...(input.project === undefined ? [] : [sql`n.project = ${input.project}`]),
        ])} ORDER BY COALESCE(n.archived_at, n.created_at) DESC, n.text DESC, n.id DESC LIMIT ${input.limit}`,
      ),

    notesById: (ids: ReadonlyArray<string>) =>
      ids.length === 0 ? Effect.succeed<ReadonlyArray<Note>>([]) : notes(sql`SELECT ${noteFields} FROM memory_notes n WHERE ${sql.in('n.id', ids)}`),

    /** Sets or clears `archived_at` on every id, or fails with the first unknown id and changes nothing. */
    setArchived: (input: { readonly ids: ReadonlyArray<string>; readonly at: number | null; readonly reason: string | null; readonly actor: string }) =>
      Effect.gen(function* () {
        const found = yield* sql<{ readonly id: string; readonly text: string }>`SELECT id, text FROM memory_notes WHERE ${sql.in('id', input.ids)}`
        const missing = input.ids.find(id => !found.some(row => row.id === id))
        if (missing !== undefined)
          return yield* Effect.fail(new MemoryNoteNotFound({ id: missing, hint: 'check the id; `notre memory list --status all` lists every note' }))
        const updated = yield* notes(
          sql`UPDATE memory_notes SET archived_at = ${input.at}, archive_reason = ${input.reason} WHERE ${sql.in('id', input.ids)} RETURNING ${noteFields}`,
        )
        const at = input.at ?? (yield* Clock.currentTimeMillis)
        const action: HistoryAction = input.at === null ? 'unarchive' : 'archive'
        const hashed = yield* Effect.forEach(found, row => Effect.map(options.sha256(row.text), textSha256 => ({ id: row.id, textSha256 })))
        yield* recordHistory(hashed.map(row => ({ noteId: row.id, action, actor: input.actor, textSha256: row.textSha256, at })))

        return updated
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    setPinned: (input: { readonly id: string; readonly pinned: boolean; readonly actor: string }) =>
      Effect.gen(function* () {
        const [note] = yield* notes(sql`UPDATE memory_notes SET pinned = ${input.pinned ? 1 : 0} WHERE id = ${input.id} RETURNING ${noteFields}`)
        if (note === undefined)
          return yield* Effect.fail(new MemoryNoteNotFound({ id: input.id, hint: 'check the id; `notre memory list --status all` lists every note' }))
        const at = yield* Clock.currentTimeMillis
        const textSha256 = yield* options.sha256(note.text)
        yield* recordHistory([{ noteId: note.id, action: input.pinned ? 'pin' : 'unpin', actor: input.actor, textSha256, at }])

        return note
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** Counts one use for each active note: an archived note is never counted. */
    recordUses: (input: { readonly ids: ReadonlyArray<string>; readonly at: number }) => {
      const ids = [...new Set(input.ids)]
      return ids.length === 0
        ? Effect.void
        : sql`UPDATE memory_notes SET uses = uses + 1, last_used_at = ${input.at}
            WHERE ${sql.in('id', ids)} AND archived_at IS NULL`.pipe(Effect.asVoid, Effect.catchTag('SqlError', failStorage))
    },

    /** The notes imported from `source`, keyed by the source's row id with the hash first imported and the note it wrote. */
    importedNotes: (source: string) =>
      sql`SELECT source_id, source_hash, note_id FROM memory_imports WHERE source = ${source} ORDER BY imported_at ASC, source_id ASC`.pipe(
        Effect.flatMap(decodeImportedNotes),
        Effect.mapError(storageFailure),
        Effect.map(rows => rows.map(row => ({ sourceId: row.source_id, sourceHash: row.source_hash, noteId: row.note_id }))),
      ),

    /** Points a replaced note at the note that replaced it, once, recording the content-free `replace` history row. */
    linkSuperseded: (input: { readonly replacedId: string; readonly byId: string; readonly actor: string; readonly at: number }) =>
      Effect.gen(function* () {
        const [before] = yield* sql<{
          readonly superseded_by: string | null
          readonly text: string
        }>`SELECT superseded_by, text FROM memory_notes WHERE id = ${input.replacedId}`
        if (before === undefined || before.superseded_by === input.byId) return
        yield* sql`UPDATE memory_notes SET superseded_by = ${input.byId} WHERE id = ${input.replacedId}`
        const textSha256 = yield* options.sha256(before.text)
        yield* recordHistory([{ noteId: input.replacedId, action: 'replace', actor: input.actor, textSha256, at: input.at }])
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** Records one applied proposal row per note it touched, holding the proposal id and never a text. */
    recordApply: (input: { readonly noteIds: ReadonlyArray<string>; readonly proposalId: string; readonly actor: string; readonly at: number }) =>
      Effect.gen(function* () {
        const ids = [...new Set(input.noteIds)]
        if (ids.length === 0) return
        const found = yield* sql<{ readonly id: string; readonly text: string }>`SELECT id, text FROM memory_notes WHERE ${sql.in('id', ids)}`
        const hashed = yield* Effect.forEach(found, row => Effect.map(options.sha256(row.text), textSha256 => ({ id: row.id, textSha256 })))
        yield* recordHistory(
          hashed.map(row => ({
            noteId: row.id,
            action: 'apply' as const,
            actor: input.actor,
            proposalId: input.proposalId,
            textSha256: row.textSha256,
            at: input.at,
          })),
        )
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    insertProposal: (proposal: Proposal) =>
      Effect.gen(function* () {
        const items = yield* encodeItems(proposal.items).pipe(Effect.mapError(storageFailure))
        const proposer = yield* encodeProposer(proposal.proposedBy).pipe(Effect.mapError(storageFailure))
        yield* sql`INSERT INTO memory_proposals (id, title, source, proposed_by, created_at, items)
          VALUES (${proposal.id}, ${proposal.title}, ${proposal.source}, ${proposer}, ${proposal.createdAt}, ${items})`

        return proposal
      }).pipe(Effect.catchTag('SqlError', failStorage)),

    updateItems: (id: string, items: ReadonlyArray<ProposalItem>) =>
      Effect.flatMap(encodeItems(items).pipe(Effect.mapError(storageFailure)), encoded =>
        sql`UPDATE memory_proposals SET items = ${encoded} WHERE id = ${id}`.pipe(Effect.asVoid, Effect.catchTag('SqlError', failStorage)),
      ),

    proposals: (input: { readonly id?: string | undefined }) =>
      sql`SELECT id, title, source, proposed_by, created_at, items FROM memory_proposals WHERE ${sql.and(
        input.id === undefined ? [] : [sql`id = ${input.id}`],
      )} ORDER BY created_at DESC, rowid DESC LIMIT 200`.pipe(
        Effect.flatMap(decodeProposals),
        Effect.mapError(storageFailure),
        Effect.map(rows =>
          rows.map((row): Proposal => ({
            id: row.id,
            title: row.title,
            source: row.source,
            proposedBy: row.proposed_by,
            createdAt: row.created_at,
            items: row.items,
          })),
        ),
      ),

    /** Records which older notes a judge said this one replaces. The older notes are untouched: a suggestion, not a delete. */
    recordSupersedes: (id: string, supersedes: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const encoded = yield* encodeSupersedes(supersedes).pipe(Effect.mapError(storageFailure))
        const [updated] = yield* notes(sql`UPDATE memory_notes SET supersedes = ${encoded} WHERE id = ${id} RETURNING ${noteFields}`)
        if (updated === undefined) return yield* failStorage({ message: `note ${id} vanished while its suggestion was recorded` })

        return updated
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** Deletes the note and its index row in one transaction; an unknown id is a typed, recoverable error. */
    forgetNote: (id: string) =>
      Effect.gen(function* () {
        const deleted = yield* sql`DELETE FROM memory_notes WHERE id = ${id} RETURNING id`
        if (deleted.length === 0)
          return yield* Effect.fail(
            new MemoryNoteNotFound({
              id,
              hint: 'check the id; `memory.list` and `memory.search` list existing notes',
            }),
          )
        if (options.fullTextSearch) yield* sql`DELETE FROM memory_notes_fts WHERE note_id = ${id}`
        yield* sql`DELETE FROM memory_history WHERE note_id = ${id}`
        yield* sql`DELETE FROM memory_moving WHERE note_id = ${id}`

        return { id, forgotten: true }
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** Records that a distill item is moving a note into a repository file and adds its content-free history row. */
    markMoving: (input: {
      readonly noteId: string
      readonly repository: string
      readonly vcs: 'jj' | 'git'
      readonly workspace: string
      readonly revision: string
      readonly commitId: string | null
      readonly path: string
      readonly text: string
      readonly draftSha256: string
      readonly leaseUntil: number
      readonly at: number
      readonly actor: string
      readonly proposalId: string
    }) =>
      Effect.gen(function* () {
        const [note] = yield* sql<{ readonly text: string }>`SELECT text FROM memory_notes WHERE id = ${input.noteId}`
        if (note === undefined) return yield* Effect.fail(new MemoryNoteNotFound({ id: input.noteId, hint: 'check the id; `memory.list` lists the notes' }))
        const textSha256 = yield* options.sha256(note.text)
        yield* sql`INSERT OR REPLACE INTO memory_moving
          (note_id, repository, vcs, workspace, revision, commit_id, path, text, text_sha256, lease_until, created_at)
          VALUES (${input.noteId}, ${input.repository}, ${input.vcs}, ${input.workspace}, ${input.revision}, ${input.commitId}, ${input.path}, ${input.text}, ${input.draftSha256}, ${input.leaseUntil}, ${input.at})`
        yield* recordHistory([{ noteId: input.noteId, action: 'distill-apply', actor: input.actor, proposalId: input.proposalId, textSha256, at: input.at }])
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** Every note currently moving, oldest first. */
    movingRows: () =>
      sql`SELECT note_id, repository, vcs, workspace, revision, commit_id, path, text, text_sha256, lease_until, created_at
          FROM memory_moving ORDER BY created_at ASC, note_id ASC`.pipe(
        Effect.flatMap(decodeMovingRows),
        Effect.mapError(storageFailure),
        Effect.map(rows =>
          rows.map((row): MovingNote => ({
            noteId: row.note_id,
            repository: row.repository,
            vcs: row.vcs,
            workspace: row.workspace,
            revision: row.revision,
            commitId: row.commit_id,
            path: row.path,
            text: row.text,
            textSha256: row.text_sha256,
            leaseUntil: row.lease_until,
            createdAt: row.created_at,
          })),
        ),
      ),

    /** Ids of the notes currently moving: they stay out of new proposals. */
    movingNoteIds: () =>
      sql`SELECT note_id FROM memory_moving`.pipe(
        Effect.map(rows => new Set(rows.map(row => String(row.note_id)))),
        Effect.catchTag('SqlError', failStorage),
      ),

    /** Updates a moving row's heartbeat baseline and lease. */
    heartbeatMoving: (input: { readonly noteId: string; readonly commitId: string; readonly leaseUntil: number }) =>
      sql`UPDATE memory_moving SET commit_id = ${input.commitId}, lease_until = ${input.leaseUntil} WHERE note_id = ${input.noteId}`.pipe(
        Effect.asVoid,
        Effect.catchTag('SqlError', failStorage),
      ),

    /** Archives a note whose drafted content is on main, clears its moving row and writes the content-free `moved` row. */
    archiveMoved: (input: { readonly noteId: string; readonly reason: string; readonly actor: string; readonly at: number }) =>
      Effect.gen(function* () {
        const [note] = yield* sql<{ readonly text: string }>`SELECT text FROM memory_notes WHERE id = ${input.noteId}`
        yield* sql`DELETE FROM memory_moving WHERE note_id = ${input.noteId}`
        if (note === undefined) return
        yield* sql`UPDATE memory_notes SET archived_at = ${input.at}, archive_reason = ${input.reason} WHERE id = ${input.noteId}`
        const textSha256 = yield* options.sha256(note.text)
        yield* recordHistory([{ noteId: input.noteId, action: 'moved', actor: input.actor, textSha256, at: input.at }])
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** Clears the moving rows of notes returned to active and writes one content-free `returned` row for each. */
    returnMoved: (input: { readonly noteIds: ReadonlyArray<string>; readonly actor: string; readonly at: number }) =>
      Effect.gen(function* () {
        const ids = [...new Set(input.noteIds)]
        if (ids.length === 0) return
        const found = yield* sql<{ readonly id: string; readonly text: string }>`SELECT id, text FROM memory_notes WHERE ${sql.in('id', ids)}`
        yield* sql`DELETE FROM memory_moving WHERE ${sql.in('note_id', ids)}`
        const hashed = yield* Effect.forEach(found, row => Effect.map(options.sha256(row.text), textSha256 => ({ id: row.id, textSha256 })))
        yield* recordHistory(hashed.map(row => ({ noteId: row.id, action: 'returned' as const, actor: input.actor, textSha256: row.textSha256, at: input.at })))
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    history: (id: string) =>
      sql`SELECT action, actor, proposal_id, text_sha256, at FROM memory_history WHERE note_id = ${id} ORDER BY at DESC, rowid DESC`.pipe(
        Effect.flatMap(decodeHistory),
        Effect.mapError(storageFailure),
        Effect.map(rows =>
          rows.map((row): HistoryEntry => ({
            action: row.action,
            actor: row.actor,
            ...(row.proposal_id === null ? {} : { proposal: row.proposal_id }),
            ...(row.text_sha256 === null ? {} : { textSha256: row.text_sha256 }),
            at: row.at,
          })),
        ),
      ),

    searchFullText: (input: SearchOptions & { readonly match: string }) =>
      sql`SELECT ${rankedFields}, bm25(memory_notes_fts) AS bm25
          FROM memory_notes_fts
          JOIN memory_notes n ON n.id = memory_notes_fts.note_id
          WHERE memory_notes_fts MATCH ${input.match} AND ${scoped(input.scope)} AND ${sql.and(current(input))}
          ORDER BY bm25(memory_notes_fts)
          LIMIT ${input.limit}`.pipe(
        Effect.flatMap(decodeRankedNotes),
        Effect.mapError(storageFailure),
        Effect.map(rows => rows.map((row, rank): SearchCandidate => ({ note: toNote(row), rank }))),
      ),

    searchLike: (input: SearchOptions & { readonly terms: ReadonlyArray<string> }) =>
      notes(
        sql`SELECT ${noteFields} FROM memory_notes n WHERE ${sql.and([
          sql.or(
            input.terms.map(term => {
              const pattern = `%${escapeLike(term)}%`
              return sql`(n.text LIKE ${pattern} ESCAPE '\\' OR n.tags LIKE ${pattern} ESCAPE '\\')`
            }),
          ),
          ...(input.scope === undefined ? [] : [sql`n.scope = ${input.scope}`]),
          ...current(input),
        ])} ORDER BY n.created_at DESC, n.rowid DESC LIMIT ${input.limit}`,
      ),

    /**
     * Personal and team notes always qualify; project and thread notes only when the digest names them; role notes only
     * when the digest names that role, so a foreign role's note never rides in on the project clause. A note a newer one
     * corrected never qualifies: the digest carries the current fact, never both sides of it.
     */
    digestNotes: (input: {
      readonly project?: string | undefined
      readonly thread?: string | undefined
      readonly role?: string | undefined
      readonly limit: number
    }) => {
      const roleScope = input.role === undefined ? undefined : `role:${input.role}`
      return notes(
        sql`SELECT ${noteFields} FROM memory_notes n WHERE ${sql.and([
          sql.or([
            sql`n.scope IN ('personal', 'team')`,
            ...(input.project === undefined ? [] : [sql`n.project = ${input.project}`]),
            ...(input.thread === undefined ? [] : [sql`n.thread = ${input.thread}`]),
            ...(roleScope === undefined ? [] : [sql`n.scope = ${roleScope}`]),
          ]),
          roleScope === undefined ? sql`n.scope NOT LIKE 'role:%'` : sql`(n.scope NOT LIKE 'role:%' OR n.scope = ${roleScope})`,
          sql`n.superseded_by IS NULL`,
          sql`n.archived_at IS NULL`,
        ])} ORDER BY n.created_at DESC, n.rowid DESC LIMIT ${input.limit}`,
      )
    },
  }
}
