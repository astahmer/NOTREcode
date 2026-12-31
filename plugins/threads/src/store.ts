import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { Duration, Effect, Match, Option, Schema, Semaphore, type Types } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Migration, rewriteInBatches } from '@notrecode/storage'
import { modelChangePartKind } from './model-changes.ts'
import type { SqlError } from 'effect/sql/SqlError'
import {
  type Message,
  MessagePart,
  type ParticipantRef,
  ParticipantRef as ParticipantRefSchema,
  type StartedByRef,
  type Thread,
  ThreadArchived,
  ThreadFork,
  ThreadImport,
  ThreadNotFound,
  ThreadProjectUnavailable,
  ThreadsInvalidCursor,
  ThreadsStorageFailure,
  ThreadTitleChanged,
} from './contracts.ts'
import { type SearchWord, ThreadSearch } from './search.ts'
import { makeSearchReads } from './search-reads.ts'
import { briefText } from './message-view.ts'
import { quotePartKind } from './quotes.ts'
import { type SeqRange, sharing, type Stretch, threadParentsKeptMigration, threadPurgingMigration, threadSharedMigration } from './thread-shared.ts'
import { makeThreadTurns, threadTurnsMigration, threadTurnWorkMigration, threadTurnSpansMigration, turnAuthorsMigration } from './thread-turns.ts'

/** The title of a thread lives in its own search entry, so renaming updates one row and the fork keeps the title. */
const titleEntryId = (thread: string): string => `title:${thread}`

/** The part kinds `message_marks` finds without reading a thread: a CLI's session and what it spent (`@notrecode/agent-runtime-contracts/ids`). */
const markKinds = ['agent.external.session', 'agent.external.spent']
/** Marked since migration 023: a subagent's launch, and (under `comment:<name>`) a message that holds a `<!--notreui` card. */
const subagentKind = 'agent.subagent'
const cardComment = 'notreui'
const cardMark = `comment:${cardComment}`
// Keep existing keys. Prefix other extensions so even a plugin kind named "comment:notreui" cannot match a card.
const existingKinds = [...markKinds, subagentKind, quotePartKind]
const extensionMark = (kind: string) => (existingKinds.includes(kind) ? kind : `extension:${kind}`)
const otherExtension = `json_extract(part.value, '$._tag') = 'Extension'
  AND json_extract(part.value, '$.kind') NOT IN (${[...existingKinds, modelChangePartKind].map(kind => `'${kind}'`).join(', ')})`
const otherMark = `'extension:' || json_extract(part.value, '$.kind')`
const markKindList = markKinds.map(kind => `'${kind}'`).join(', ')
const isMark = `json_extract(part.value, '$._tag') = 'Extension' AND json_extract(part.value, '$.kind') IN (${markKindList})`
/** The later marks a message row takes, one row per kind: read once per message, whatever the number of kinds. */
const laterMarks = (row: string) => `(SELECT '${subagentKind}' AS kind UNION ALL SELECT '${cardMark}') mark
          WHERE CASE mark.kind WHEN '${cardMark}' THEN ${row}.parts LIKE '%<!--${cardComment}%' ELSE ${row}.parts LIKE '%"${subagentKind}"%'
            AND EXISTS (SELECT 1 FROM json_each(${row}.parts) part WHERE json_extract(part.value, '$._tag') = 'Extension' AND json_extract(part.value, '$.kind') = '${subagentKind}') END`
/** Whether a message row holds a quote a person sent, as the trigger and the batch read it alike. */
const holdsQuote = (row: string) =>
  `${row}.parts LIKE '%"${quotePartKind}"%' AND EXISTS (SELECT 1 FROM json_each(${row}.parts) part WHERE json_extract(part.value, '$._tag') = 'Extension' AND json_extract(part.value, '$.kind') = '${quotePartKind}')`

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-threads-messages',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            project TEXT,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            archived_at INTEGER
          )`,
          sql`CREATE INDEX threads_by_update ON threads (updated_at DESC)`,
          sql`CREATE TABLE messages (
            id TEXT NOT NULL UNIQUE,
            thread_id TEXT NOT NULL REFERENCES threads(id),
            seq INTEGER NOT NULL,
            parts TEXT NOT NULL,
            author TEXT NOT NULL,
            on_behalf_of TEXT,
            correlation_id TEXT NOT NULL,
            at INTEGER NOT NULL,
            PRIMARY KEY (thread_id, seq)
          )`,
        ]),
      ),
    ),
  },
  {
    id: '002-threads-fork-import',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE threads ADD COLUMN forked_from TEXT`,
          sql`ALTER TABLE threads ADD COLUMN imported_from TEXT`,
          // Keyset pagination reads (updated_at, id) descending, so the tie-break never sorts a page in memory.
          sql`CREATE INDEX threads_by_update_id ON threads (updated_at DESC, id DESC)`,
        ]),
      ),
    ),
  },
  {
    id: '003-threads-search',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE thread_search_entries (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL REFERENCES threads(id),
            kind TEXT NOT NULL,
            text TEXT NOT NULL
          )`,
          sql`CREATE INDEX thread_search_entries_by_thread ON thread_search_entries (thread_id)`,
          sql`INSERT INTO thread_search_entries (id, thread_id, kind, text) SELECT 'title:' || id, id, 'title', title FROM threads`,
          // Backfill the text of existing messages: one entry per message, its Text parts joined exactly as the
          // runtime writer joins them, so an upgraded database is searchable without a reindex.
          sql`INSERT INTO thread_search_entries (id, thread_id, kind, text)
            SELECT m.id, m.thread_id, 'message', group_concat(json_extract(part.value, '$.text'), ' ')
            FROM messages m, json_each(m.parts) part
            WHERE json_extract(part.value, '$._tag') = 'Text'
            GROUP BY m.id`,
        ]),
      ),
    ),
  },
  {
    id: '004-threads-links',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // One recorded parent per thread (delegation, handoff, …); forks and imports keep their own columns.
          sql`CREATE TABLE thread_links (
            thread_id TEXT PRIMARY KEY REFERENCES threads(id),
            parent_thread TEXT NOT NULL,
            kind TEXT NOT NULL,
            seq INTEGER,
            created_at INTEGER NOT NULL
          )`,
          sql`CREATE INDEX thread_links_by_parent ON thread_links (parent_thread)`,
          // `threads.tree` finds the children of a thread by these, so a walk down never scans every thread.
          sql`CREATE INDEX threads_by_fork_source ON threads (json_extract(forked_from, '$.threadId'))`,
          sql`CREATE INDEX threads_by_import_source ON threads (json_extract(imported_from, '$.threadId'))`,
        ]),
      ),
    ),
  },
  {
    id: '005-messages-chain',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE messages ADD COLUMN chain TEXT`),
  },
  {
    id: '006-messages-by-correlation',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE INDEX messages_by_correlation ON messages (thread_id, correlation_id)`),
    ),
  },
  {
    // One reader's place in one thread (`threads.seen`, `threads.see`): the newest seq they saw.
    id: '007-thread-seen',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE thread_seen (thread_id TEXT NOT NULL, participant TEXT NOT NULL, seq INTEGER NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY (thread_id, participant))`,
      ),
    ),
  },
  {
    // One reader's marks on one thread (`threads.mark`): done holds the newest seq when it was marked.
    id: '008-thread-marks',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE thread_marks (thread_id TEXT NOT NULL, participant TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, done_seq INTEGER, snoozed_until INTEGER, PRIMARY KEY (thread_id, participant))`,
      ),
    ),
  },
  {
    // A plain chat started with no folder (`threads.create` with `folder: "none"`); NULL for every other thread.
    id: '010-thread-folder',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE threads ADD COLUMN folder TEXT`)),
  },
  {
    // When each purged thread went: the one fact a purge keeps, so what the thread left behind can be dated from it.
    id: '012-thread-purges',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE thread_purges (id TEXT PRIMARY KEY, purged_at INTEGER NOT NULL) WITHOUT ROWID`),
    ),
  },
  {
    // The few messages that change a thread's model (`threads.model`): without it each read scanned every part of the thread.
    id: '013-messages-model-changes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE INDEX messages_model_changes ON messages (thread_id, seq) WHERE parts LIKE '%"${sql.literal(modelChangePartKind)}"%'`),
    ),
  },
  {
    // The last message rowid the start-up search backfill checked, so a start reads only the messages after it.
    id: '014-thread-search-backfill',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE thread_search_backfill (source TEXT PRIMARY KEY, last_rowid INTEGER NOT NULL) WITHOUT ROWID`),
    ),
  },
  {
    // The segment holding an archived thread's older messages (`upto_seq` and below) once they left the database.
    id: '015-thread-cold-messages',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE thread_cold_messages (
          thread_id TEXT PRIMARY KEY,
          file TEXT NOT NULL,
          rows INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          upto_seq INTEGER NOT NULL,
          archived_at INTEGER NOT NULL
        ) WITHOUT ROWID`,
      ),
    ),
  },
  {
    // Started by (multiplayer M77): the two expressions `startedByClause` compares, so a list, its search and its counts
    // narrowed to a few creators read their rows instead of every thread's JSON.
    id: '016-threads-by-creator',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE INDEX threads_by_creator ON threads (json_extract(created_by, '$.id'), json_extract(created_by, '$.installation'))`),
    ),
  },
  {
    // What a message was made from (`messages.send` `once`): two readers of one CLI session, in one process or in two,
    // store what they both read a single time. A table of its own: an index on `messages` would read all of it at a boot.
    id: '017-message-once',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE message_once (thread_id TEXT NOT NULL, once TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY (thread_id, once)) WITHOUT ROWID`,
      ),
    ),
  },
  {
    // `threads_by_update_id` starts with the same column, so it answers all this one did; every message moved both.
    id: '018-threads-one-update-index',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`DROP INDEX threads_by_update`)),
  },
  // The few messages a CLI turn left its session or its spending in: a turn's start and a steer ask for the newest, and a
  // thread holding fewer than one page of them was read whole (2026-12-24: 16 s cold, 69,942 messages). A table of its own,
  // filled in batches: an index over `messages` holds the write lock while it reads all of them. The triggers keep it for
  // every writer, a serve of the version before included.
  rewriteInBatches({
    id: '021-message-marks',
    table: 'messages',
    prepare: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE message_marks (
          thread_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          seq INTEGER NOT NULL,
          PRIMARY KEY (thread_id, kind, seq)
        ) WITHOUT ROWID`
        yield* sql`CREATE TRIGGER message_marks_added AFTER INSERT ON messages WHEN NEW.parts LIKE '%"agent.external.s%' BEGIN
          INSERT OR IGNORE INTO message_marks (thread_id, kind, seq)
          SELECT NEW.thread_id, json_extract(part.value, '$.kind'), NEW.seq FROM json_each(NEW.parts) part WHERE ${sql.literal(isMark)};
        END`
        yield* sql`CREATE TRIGGER message_marks_removed AFTER DELETE ON messages WHEN OLD.parts LIKE '%"agent.external.s%' BEGIN
          DELETE FROM message_marks WHERE thread_id = OLD.thread_id AND kind IN (${sql.literal(markKindList)}) AND seq = OLD.seq;
        END`
      }),
    ),
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        Effect.asVoid(
          sql`INSERT OR IGNORE INTO message_marks (thread_id, kind, seq)
            SELECT m.thread_id, json_extract(part.value, '$.kind'), m.seq FROM messages m, json_each(m.parts) part
            WHERE m.rowid > ${after} AND m.rowid <= ${upTo} AND m.parts LIKE '%"agent.external.s%' AND ${sql.literal(isMark)}`,
        ),
      ),
  }),
  threadTurnsMigration,
  // Opening a thread asks which messages hold a card, and a delegation asks whether one launched a subagent; most hold
  // neither, so both read the text of the whole thread (2026-12-24: 10.8 s cold, 75,148 messages, the server held).
  rewriteInBatches({
    id: '023-card-and-subagent-marks',
    table: 'messages',
    prepare: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TRIGGER message_marks_later_added AFTER INSERT ON messages BEGIN
          INSERT OR IGNORE INTO message_marks (thread_id, kind, seq) SELECT NEW.thread_id, mark.kind, NEW.seq FROM ${sql.literal(laterMarks('NEW'))};
        END`
        yield* sql`CREATE TRIGGER message_marks_later_removed AFTER DELETE ON messages BEGIN
          DELETE FROM message_marks WHERE thread_id = OLD.thread_id AND kind IN (${sql.literal(`'${subagentKind}', '${cardMark}'`)}) AND seq = OLD.seq;
        END`
      }),
    ),
    // `CROSS JOIN` keeps the messages outside, so a batch reads each text once.
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        Effect.asVoid(
          sql`INSERT OR IGNORE INTO message_marks (thread_id, kind, seq)
            SELECT m.thread_id, mark.kind, m.seq FROM messages m CROSS JOIN ${sql.literal(laterMarks('m'))} AND m.rowid > ${after} AND m.rowid <= ${upTo}`,
        ),
      ),
  }),
  threadTurnWorkMigration,
  turnAuthorsMigration,
  // The number of a thread's newest message, on the thread's own row, which each message writes anyway. Counting the
  // threads asked `messages` for it, one page of the index per thread, more than the whole page cache holds (2026-12-25:
  // 754 pages at every count). A trigger keeps it for every writer, a serve of the version before included, and a message
  // that comes back from the archive never lowers it.
  rewriteInBatches({
    id: '028-thread-newest-seq',
    table: 'threads',
    // Each thread asks for a page of its own, so a batch stays a few tens of milliseconds on a cold file.
    batchSize: 100,
    prepare: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE threads ADD COLUMN newest_seq INTEGER NOT NULL DEFAULT 0`
        yield* sql`CREATE TRIGGER thread_newest_seq AFTER INSERT ON messages BEGIN
          UPDATE threads SET newest_seq = NEW.seq WHERE id = NEW.thread_id AND newest_seq < NEW.seq;
        END`
      }),
    ),
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        Effect.asVoid(
          sql`UPDATE threads SET newest_seq = COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.thread_id = threads.id), 0)
            WHERE rowid > ${after} AND rowid <= ${upTo}`,
        ),
      ),
  }),
  threadTurnSpansMigration,
  {
    // The search entries whose text a service inserted, which rank after what a person or an agent wrote. A table of its own:
    // an index over the entries would read all of them. A server fills in the older ones (`ThreadSearchIndex.noteInserted`).
    id: '030-thread-search-inserted',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE thread_search_inserted (entry INTEGER PRIMARY KEY)`,
          // SQLite may give the number of a deleted entry to a later one.
          sql`CREATE TRIGGER thread_search_inserted_delete AFTER DELETE ON thread_search_entries BEGIN
            DELETE FROM thread_search_inserted WHERE entry = old.rowid;
          END`,
        ]),
      ),
    ),
  },
  threadSharedMigration,
  threadPurgingMigration,
  {
    // Where each deleted thread itself came from, ids only: its forks still follow the chain to the thread they all began in.
    // Null for one deleted before this, and for an import, whose chain ends there.
    id: '033-thread-purges-origin',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE thread_purges ADD COLUMN forked_from TEXT`
        // migration-guard-allow: one short row per deleted thread, and the index starts empty: the column was added a line above.
        yield* sql`CREATE INDEX thread_purges_by_fork_source ON thread_purges (json_extract(forked_from, '$.threadId')) WHERE forked_from IS NOT NULL`
      }),
    ),
  },
  threadParentsKeptMigration,
  {
    id: '035-thread-temporary',
    run: Effect.gen(function* () {
      const sql = Effect.service(SqlClient.SqlClient)
      yield* Effect.flatMap(sql, sql => sql`ALTER TABLE threads ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0`)
      // migration-guard-allow: a partial index over the handful of hidden threads, made here because the column it reads
      // is made here; `temporaryThreads` reads it on every sweep, and a scan of every thread per sweep is what
      // `tooling/sql-plans` refuses.
      yield* Effect.flatMap(sql, sql => sql`CREATE INDEX threads_temporary ON threads (temporary) WHERE temporary = 1`)
    }),
  },
  // The annotations a person sent are asked for on every page of a thread, and most threads hold none, so the read went
  // through the whole thread.
  rewriteInBatches({
    id: '036-quote-marks',
    table: 'messages',
    prepare: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TRIGGER message_marks_quote_added AFTER INSERT ON messages WHEN ${sql.literal(holdsQuote('NEW'))} BEGIN
          INSERT OR IGNORE INTO message_marks (thread_id, kind, seq) VALUES (NEW.thread_id, ${sql.literal(`'${quotePartKind}'`)}, NEW.seq);
        END`
        yield* sql`CREATE TRIGGER message_marks_quote_removed AFTER DELETE ON messages BEGIN
          DELETE FROM message_marks WHERE thread_id = OLD.thread_id AND kind = ${sql.literal(`'${quotePartKind}'`)} AND seq = OLD.seq;
        END`
      }),
    ),
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        Effect.asVoid(
          sql`INSERT OR IGNORE INTO message_marks (thread_id, kind, seq)
            SELECT m.thread_id, ${sql.literal(`'${quotePartKind}'`)}, m.seq FROM messages m
            WHERE m.rowid > ${after} AND m.rowid <= ${upTo} AND ${sql.literal(holdsQuote('m'))}`,
        ),
      ),
  }),
  {
    // 1 once the search entries of an archived segment hold the words a reader is shown; the background hold sets it, one segment at a time.
    // migration-guard-allow: the index has one row per archived segment; building it takes 0 ms over 500 rows and 1 ms over 5,000 (m1, 2026-12-28), once
    id: '037-thread-cold-shown-words',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`ALTER TABLE thread_cold_messages ADD COLUMN shown_words INTEGER NOT NULL DEFAULT 0`,
        sql`CREATE INDEX thread_cold_messages_shown_words ON thread_cold_messages (shown_words, archived_at, thread_id)`,
      ),
    ),
  },
  {
    // Where a reader dragged a thread in a flat list (`threads.mark { orderAt }`): it sorts as if last written then. NULL keeps its own time.
    id: '038-thread-marks-order',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE thread_marks ADD COLUMN order_at REAL`)),
  },
  // As in 021, cover concurrent writers before backfilling old messages in short batches.
  rewriteInBatches({
    id: '039-extension-marks',
    table: 'messages',
    prepare: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TRIGGER message_marks_extension_added AFTER INSERT ON messages WHEN NEW.parts LIKE '%"Extension"%' BEGIN
          INSERT OR IGNORE INTO message_marks (thread_id, kind, seq)
          SELECT NEW.thread_id, ${sql.literal(otherMark)}, NEW.seq FROM json_each(NEW.parts) part WHERE ${sql.literal(otherExtension)};
        END`
        yield* sql`CREATE TRIGGER message_marks_extension_removed AFTER DELETE ON messages WHEN OLD.parts LIKE '%"Extension"%' BEGIN
          DELETE FROM message_marks WHERE thread_id = OLD.thread_id AND seq = OLD.seq
            AND kind IN (SELECT ${sql.literal(otherMark)} FROM json_each(OLD.parts) part WHERE ${sql.literal(otherExtension)});
        END`
      }),
    ),
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        Effect.asVoid(
          sql`INSERT OR IGNORE INTO message_marks (thread_id, kind, seq)
            SELECT m.thread_id, ${sql.literal(otherMark)}, m.seq FROM messages m CROSS JOIN json_each(m.parts) part
            WHERE m.rowid > ${after} AND m.rowid <= ${upTo} AND m.parts LIKE '%"Extension"%' AND ${sql.literal(otherExtension)}`,
        ),
      ),
  }),
]

/** One reader's marks on one thread, as `thread_marks` keeps them; `orderAt` is `null` until they drag it. */
interface ThreadMarks {
  readonly pinned: boolean
  readonly doneSeq: number | null
  readonly snoozedUntil: number | null
  readonly orderAt: number | null
}

const ParticipantJson = Schema.fromJsonString(ParticipantRefSchema)
const ChainJson = Schema.fromJsonString(Schema.Array(ParticipantRefSchema))
const PartsJson = Schema.fromJsonString(Schema.Array(MessagePart))
const ForkJson = Schema.fromJsonString(ThreadFork)
const ImportJson = Schema.fromJsonString(ThreadImport)
/** What an import writes: the ids its messages had at the source stay in the row, and `threadColumns` leaves them there. */
const StoredImportJson = Schema.fromJsonString(Schema.Struct({ ...ThreadImport.fields, messageIds: Schema.Array(Schema.String) }))
const decodePurges = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ purged_at: Schema.Number, forked_from: Schema.NullOr(ForkJson) })))
const decodeStepsUp = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      project: Schema.NullOr(Schema.String),
      parent: Schema.NullOr(Schema.String),
      kind: Schema.NullOr(Schema.String),
      imported: Schema.NullOr(Schema.String),
      forked: Schema.NullOr(Schema.String),
    }),
  ),
)
const decodeForkEnds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String, upto: Schema.Number })))

const ThreadRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
  created_by: ParticipantJson,
  created_at: Schema.Number,
  updated_at: Schema.Number,
  archived_at: Schema.NullOr(Schema.Number),
  forked_from: Schema.NullOr(ForkJson),
  imported_from: Schema.NullOr(ImportJson),
  folder: Schema.NullOr(Schema.Literal('none')),
  temporary: Schema.Number,
})

const MessageRow = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.String,
  seq: Schema.Number,
  parts: PartsJson,
  author: ParticipantJson,
  on_behalf_of: Schema.NullOr(ParticipantJson),
  chain: Schema.NullOr(ChainJson),
  correlation_id: Schema.String,
  at: Schema.Number,
})

const FoundMessageRow = Schema.Struct({ id: Schema.String, seq: Schema.Number, at: Schema.Number, author: ParticipantJson, text: Schema.String })
/** One message a search inside a thread found, with the text it was found by. */
export type FoundMessage = typeof FoundMessageRow.Type

const LinkedRowDb = Schema.Struct({
  ...ThreadRow.fields,
  link_parent: Schema.NullOr(Schema.String),
  link_kind: Schema.NullOr(Schema.String),
  link_seq: Schema.NullOr(Schema.Number),
})
const CountRow = Schema.Struct({ thread_id: Schema.String, first_seq: Schema.NullOr(Schema.Number), last_seq: Schema.NullOr(Schema.Number) })

const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(ThreadRow))
const decodeThreadIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))
const decodeLinkKinds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread_id: Schema.String, kind: Schema.String })))
const UnlistedForkRow = Schema.Struct({ thread_id: Schema.String, parent_thread: Schema.String, updated_at: Schema.Number })
const decodeUnlistedForks = Schema.decodeUnknownEffect(Schema.Array(UnlistedForkRow))
const decodeSeqAhead = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ seq: Schema.NullOr(Schema.Number) })))
type PageTiming = { messagesSteps: number; messagesSqlMs: number; messagesWaitMs: number }

const decodeMessages = Schema.decodeUnknownEffect(Schema.Array(MessageRow))
const decodeFoundMessages = Schema.decodeUnknownEffect(Schema.Array(FoundMessageRow))
const decodeSearchEntries = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ entry: Schema.Number, id: Schema.String, text: Schema.String })))
const decodePlacedEntries = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ entry: Schema.Number, id: Schema.String, text: Schema.String, seq: Schema.Number })),
)
const decodeMessageSizes = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ seq: Schema.Number, bytes: Schema.Number })))
const decodeStoredParts = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, seq: Schema.Number, at: Schema.Number, parts: Schema.String })),
)
const decodeFindMessages = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      seq: Schema.Number,
      text: Schema.NullOr(Schema.String),
      parts: Schema.optionalKey(Schema.NullOr(Schema.String)),
      original: Schema.optionalKey(Schema.NullOr(Schema.String)),
      author: Schema.NullOr(Schema.String),
    }),
  ),
)
const decodeLinkedRows = Schema.decodeUnknownEffect(Schema.Array(LinkedRowDb))
const decodeCountRows = Schema.decodeUnknownEffect(Schema.Array(CountRow))
const encodeParticipant = (participant: ParticipantRef) => Effect.mapError(Schema.encodeEffect(ParticipantJson)(participant), storageFailure)
const encodeChain = (chain: ReadonlyArray<ParticipantRef>) => Effect.mapError(Schema.encodeEffect(ChainJson)(chain), storageFailure)
const encodeParts = (parts: ReadonlyArray<MessagePart>) => Effect.mapError(Schema.encodeEffect(PartsJson)(parts), storageFailure)
const encodeFork = (fork: ThreadFork) => Effect.mapError(Schema.encodeEffect(ForkJson)(fork), storageFailure)
const encodeImport = (imported: ThreadImport, messageIds: ReadonlyArray<string>) =>
  Effect.mapError(Schema.encodeEffect(StoredImportJson)({ ...imported, messageIds }), storageFailure)

const toThread = (row: typeof ThreadRow.Type): Thread => {
  const thread: Types.Mutable<Thread> = {
    id: row.id,
    title: row.title,
    project: row.project,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    forkedFrom: row.forked_from,
    importedFrom: row.imported_from,
  }
  if (row.folder !== null) thread.folder = row.folder
  if (row.temporary === 1) thread.temporary = true
  return thread
}

const toMessage = (row: typeof MessageRow.Type): Message => {
  const message: Message = {
    id: row.id,
    thread: row.thread_id,
    seq: row.seq,
    parts: row.parts,
    author: row.author,
    onBehalfOf: row.on_behalf_of,
    correlationId: row.correlation_id,
    at: row.at,
  }
  return row.chain === null ? message : { ...message, chain: row.chain }
}

const storageFailure = (cause: { readonly message: string }) =>
  new ThreadsStorageFailure({
    message: `threads storage failed: ${cause.message}`,
    hint: 'check that the database file is writable and not held by another process, then retry',
  })

const failStorage = (cause: { readonly message: string }) => Effect.fail(storageFailure(cause))

const threadNotFound = (thread: string) =>
  new ThreadNotFound({ thread, hint: 'check the id; `notre threads list --all` lists every thread, archived ones included' })

const threadArchived = (thread: string) => new ThreadArchived({ thread, hint: 'archived threads only read; `threads.unarchive` restores them' })

const invalidCursor = (cursor: string) =>
  new ThreadsInvalidCursor({
    cursor,
    hint: 'pass `--cursor` the `next` value a previous `notre threads list` printed, unchanged, or omit it to start over',
  })

/**
 * A thread's columns. The ids an imported thread's messages had are cut off inside the statement: at 70,000 messages they
 * are 0.6 MB, and copying and decoding them took most of every read of the thread. Written out, not built by a function:
 * `tooling/sql-plans` reads the statements from the source.
 */
const threadColumns = `id, title, project, created_by, created_at, updated_at, archived_at, forked_from, folder, temporary,
  CASE WHEN imported_from IS NOT NULL THEN json_object('threadId', json_extract(imported_from, '$.threadId'),
    'exportedAt', json_extract(imported_from, '$.exportedAt')) END AS imported_from`
/** `threadColumns` for a statement that joins `threads` with another table. */
const qualifiedThreadColumns = `threads.id, threads.title, threads.project, threads.created_by, threads.created_at, threads.updated_at, threads.archived_at, threads.forked_from, threads.folder, threads.temporary,
  CASE WHEN threads.imported_from IS NOT NULL THEN json_object('threadId', json_extract(threads.imported_from, '$.threadId'),
    'exportedAt', json_extract(threads.imported_from, '$.exportedAt')) END AS imported_from`
/**
 * A page of messages is read in steps, and everything else gets its turn between two. SQLite asks the disk for one piece at
 * a time and the server waits for each: 101 messages took 157 to 405 calls and held it 116 to 130 ms in the middle, cold
 * (Linux, 2026-12-25). What a message costs depends on its size and on the disk, so the first step reads `firstStep`
 * messages and each later one as many as fit in `stepMillis` at the pace of the one before, at most twice as many.
 */
const firstStep = 5
const largestStep = 40
const stepMillis = 10
/** Places of the thread one step of a filtered page goes over at most: it may pass many messages to find one. */
const widestStep = 100
/** The places one page of what people wrote goes over while the thread's turns are still being worked out; it says so and where to go on. */
const soughtPlaces = 1000

/** What one row of the thread list reads of its messages: the newest few after a reader's place, never the thread. */
export const factsPage = 20

const messageColumns = 'id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at'
/**
 * A message's parts as `MessageViews.brief` leaves them, cut inside the statement: a page of 500 messages of an agent's
 * work weighed up to 0.9 MB, all of it copied and decoded to count a few of its fields.
 */
const briefParts = `(SELECT json_group_array(json(piece)) FROM (
    SELECT CASE json_extract(part.value, '$._tag')
      WHEN 'Text' THEN json_set(part.value, '$.text', substr(ltrim(json_extract(part.value, '$.text'), char(32, 9, 13, 10)), 1, ${briefText}))
      WHEN 'ToolCall' THEN json_object('_tag', 'ToolCall', 'callId', json_extract(part.value, '$.callId'), 'tool', json_extract(part.value, '$.tool'), 'input', NULL)
      WHEN 'Extension' THEN json_object('_tag', 'Extension', 'kind', json_extract(part.value, '$.kind'),
        'data', json(CASE WHEN json_type(part.value, '$.data.runId') = 'text' THEN json_object('runId', json_extract(part.value, '$.data.runId')) END))
      END AS piece
    FROM json_each(messages.parts) part ORDER BY part.key) WHERE piece IS NOT NULL) AS parts`

/** Where a thread hangs and why: its recorded parent (`threads.link`). */
export interface ThreadLink {
  readonly parent: string
  readonly kind: string
  readonly seq: number | null
  readonly at: number
}

interface NewMessage {
  readonly id: string
  readonly thread: string
  readonly parts: ReadonlyArray<MessagePart>
  readonly author: ParticipantRef
  readonly onBehalfOf: ParticipantRef | null
  readonly chain: ReadonlyArray<ParticipantRef> | null
  readonly correlationId: string
  readonly at: number
}

interface SearchEntry {
  readonly id: string
  readonly thread: string
  readonly kind: 'title' | 'message'
  readonly text: string
  /** A service put the text there, as an instruction file: nobody in the thread wrote it. */
  readonly inserted?: boolean
}

/** A thread with the parent a plugin recorded for it through `threads.link`, if any. */
export interface LinkedThread {
  readonly thread: Thread
  readonly link: { readonly parentId: string; readonly kind: string; readonly seq: number | null } | null
}

const toLinked = (row: typeof LinkedRowDb.Type): LinkedThread => ({
  thread: toThread(row),
  link: row.link_parent === null || row.link_kind === null ? null : { parentId: row.link_parent, kind: row.link_kind, seq: row.link_seq },
})

/** A page cursor: the last row's `(updated_at, id)`, opaque to callers. */
interface ThreadCursor {
  readonly updatedAt: number
  readonly id: string
}

const encodeCursor = (cursor: ThreadCursor): string => `${cursor.updatedAt}:${cursor.id}`

const decodeCursor = (raw: string): ThreadCursor | undefined => {
  const separator = raw.indexOf(':')
  if (separator <= 0) return undefined
  const updatedAt = Number(raw.slice(0, separator))
  const id = raw.slice(separator + 1)
  if (!Number.isSafeInteger(updatedAt) || id.length === 0) return undefined
  return { updatedAt, id }
}

interface StoreOptions {
  readonly sql: SqlClient.SqlClient
  /** False where nothing runs `fillTurns` (a one-shot command): a read there works the turns of a thread out itself. */
  readonly turnsFilled?: boolean
}

/** The threads and the messages each stores itself; what a fork refers to in another thread is `sharing`'s. */
const makeOwnStore = (options: StoreOptions) => {
  const sql = options.sql
  const turns = makeThreadTurns(sql, { filled: options.turnsFilled !== false })
  const threadFields = sql.literal(threadColumns)
  const joinedThreadFields = sql.literal(qualifiedThreadColumns)
  const messageFields = sql.literal(messageColumns)
  const briefFields = sql.literal(messageColumns.replace('parts', () => briefParts))
  const authorFields = sql.literal(messageColumns.replace('parts', () => `'[]' AS parts`))
  /** The extra `AND` a page filtered by correlation id adds, or nothing when it asks for the whole thread. */
  const correlationKey = (correlationId: string | undefined) => (correlationId === undefined ? sql.literal('') : sql`AND correlation_id = ${correlationId}`)
  // `+seq` keeps SQLite from walking the whole thread by `seq` to find one correlation id: it takes `messages_by_correlation`
  // and sorts the few messages under that id (2026-12-24: 92.7 ms to 0.015 ms in a thread of 69,942 messages, no match).
  // The kinds `message_marks` keeps are read from their marks instead (`markOf`), in the page's order, so they need no sort.
  const walksThread = (input: {
    readonly correlationId?: string | undefined
    readonly runIds?: ReadonlyArray<string> | undefined
    readonly extension?: string | undefined
    readonly comment?: string | undefined
  }) => input.correlationId === undefined && input.runIds === undefined && input.extension === undefined && input.comment !== cardComment
  /** The mark a page is read from: SQLite goes over the marks in order and stops at the page's limit, however many the thread has. */
  const markOf = (input: Parameters<typeof walksThread>[0]) => {
    if (input.correlationId !== undefined || input.runIds !== undefined) return undefined
    if (input.extension !== undefined && input.extension !== modelChangePartKind) return extensionMark(input.extension)

    return input.comment === cardComment ? cardMark : undefined
  }
  // `messages_model_changes` holds the model changes of a thread by `seq` already: no sort, so a page stops at its limit.
  const seqKey = (input: Parameters<typeof walksThread>[0]) =>
    sql.literal(
      walksThread(input) || (input.correlationId === undefined && input.runIds === undefined && input.extension === modelChangePartKind) ? 'seq' : '+seq',
    )
  /**
   * What the named runs posted, by three spans of `messages_by_correlation` each: the run id alone, `<run id>/…` and
   * `<run id>:…`. A plain prefix would also take the run whose id is this one with a letter more.
   */
  const runKey = (runIds: ReadonlyArray<string> | undefined, thread: string) =>
    runIds === undefined
      ? sql.literal('')
      : sql`AND seq IN (SELECT posted.seq FROM json_each(${JSON.stringify(
          runIds.flatMap(id => [
            [id, `${id}\u0001`],
            [`${id}/`, `${id}0`],
            [`${id}:`, `${id};`],
          ]),
        )}) AS span CROSS JOIN messages AS posted WHERE posted.thread_id = ${thread}
          AND posted.correlation_id >= json_extract(span.value, '$[0]') AND posted.correlation_id < json_extract(span.value, '$[1]'))`
  // Keep the literal predicate of the model-change partial index. Other kinds use bound mark keys.
  const extensionKey = (kind: string | undefined, thread: string) =>
    kind === undefined
      ? sql.literal('')
      : kind !== modelChangePartKind
        ? sql`AND +seq IN (SELECT seq FROM message_marks WHERE thread_id = ${thread} AND kind = ${extensionMark(kind)})`
        : sql`AND parts LIKE '%"${sql.literal(modelChangePartKind)}"%' AND EXISTS (SELECT 1 FROM json_each(parts) part
          WHERE json_extract(part.value, '$._tag') = 'Extension' AND json_extract(part.value, '$.kind') = ${kind})`
  /** The messages that hold `<!--name`; the contract keeps the name to letters, digits and dashes, so it holds no wildcard. */
  const commentKey = (name: string | undefined, thread: string) =>
    name === undefined
      ? sql.literal('')
      : name === cardComment
        ? sql`AND +seq IN (SELECT seq FROM message_marks WHERE thread_id = ${thread} AND kind = ${cardMark})`
        : sql`AND parts LIKE ${`%<!--${name}%`}`
  const authorKey = (kind: string | undefined) => (kind === undefined ? sql.literal('') : sql`AND json_extract(author, '$.kind') = ${kind}`)
  const notByKey = (id: string | undefined) => (id === undefined ? sql.literal('') : sql`AND json_extract(author, '$.id') <> ${id}`)
  /** The extra `AND` that keeps a page in one stretch of the thread. */
  const amongKey = (among: SeqRange | undefined, seq: ReturnType<typeof sql.literal>) =>
    among === undefined ? sql.literal('') : sql`AND ${seq} > ${among.after} AND ${seq} <= ${among.upto}`
  /** The extra `AND` that keeps a page among the thread's newest `within` messages; a shorter thread is read whole. */
  const withinKey = (input: { readonly thread: string; readonly within?: number | undefined }, seq: ReturnType<typeof sql.literal>) =>
    input.within === undefined
      ? sql.literal('')
      : sql`AND ${seq} >= coalesce((SELECT seq FROM messages WHERE thread_id = ${input.thread} ORDER BY seq DESC LIMIT 1 OFFSET ${input.within - 1}), 0)`
  const oneThread = (thread: string) => (rows: ReadonlyArray<Thread>) => {
    const [first] = rows
    return first ? Effect.succeed(first) : Effect.fail(threadNotFound(thread))
  }
  const threads = (query: Effect.Effect<ReadonlyArray<unknown>, SqlError>) =>
    query.pipe(
      Effect.flatMap(decodeThreads),
      Effect.mapError(storageFailure),
      Effect.map(rows => rows.map(toThread)),
    )
  const messages = (query: Effect.Effect<ReadonlyArray<unknown>, SqlError>, timing?: PageTiming) =>
    (timing === undefined
      ? query
      : Effect.map(Effect.timed(query), ([elapsed, rows]) => {
          timing.messagesSteps++
          timing.messagesSqlMs += Duration.toMillis(elapsed)
          return rows
        })
    ).pipe(
      Effect.flatMap(decodeMessages),
      Effect.mapError(storageFailure),
      Effect.map(rows => rows.map(toMessage)),
    )
  /**
   * How many places of the thread a filtered page went over to find its rows, on the span of whoever asked. A slow page that
   * went over 20,000 asked from too far back; one that went over 30 did not, and is slow for another reason.
   */
  const sayWalked = Effect.fnUntraced(function* (
    input: {
      readonly thread: string
      readonly cursor: number | undefined
      readonly order: 'asc' | 'desc'
      readonly limit: number
      readonly within?: number | undefined
      readonly among?: SeqRange | undefined
      readonly walked?: ((places: number) => void) | undefined
    },
    rows: ReadonlyArray<Message>,
  ) {
    // A page that is not full went on to the end of the thread; a full one stopped at its last row.
    const stoppedAt = rows.length === input.limit ? rows.at(-1)?.seq : undefined
    const newest = sql<{ readonly seq: number | null }>`SELECT MAX(seq) AS seq FROM messages WHERE thread_id = ${input.thread}`.pipe(
      Effect.mapError(storageFailure),
      Effect.map(found => Math.min(found[0]?.seq ?? 0, input.among?.upto ?? Number.MAX_SAFE_INTEGER)),
    )
    const oldest = input.among?.after ?? 0
    const places =
      input.order === 'asc'
        ? (stoppedAt ?? (yield* newest)) - Math.max(input.cursor ?? 0, oldest)
        : (input.cursor === undefined ? yield* newest : Math.min(input.cursor - 1, input.among?.upto ?? input.cursor)) - ((stoppedAt ?? oldest + 1) - 1)
    const messagesWalked = Math.max(0, Math.min(places, input.within ?? places))
    if (input.walked === undefined) yield* Effect.annotateCurrentSpan({ messagesWalked })
    else input.walked(messagesWalked)
  })
  const before = (among: SeqRange | undefined) => (among === undefined ? Number.MAX_SAFE_INTEGER : Math.min(among.upto + 1, Number.MAX_SAFE_INTEGER))
  const steps = Semaphore.makeUnsafe(1)
  /**
   * One step of a page, once other work had its turn. Several pages at once take turns: without it, a step of each runs
   * before anything else does. The first step waits only for another page: a page that fits in it is read in one go, so
   * what its caller wrote before and writes after are seen together. Inside a transaction it waits for nobody: the
   * transaction holds the connection the page before it needs to go on.
   */
  const inTurn = <A, E>(first: boolean, read: Effect.Effect<A, E>, timing?: PageTiming) =>
    Effect.flatMap(Effect.serviceOption(sql.transactionService), transaction => {
      if (Option.isSome(transaction)) return read
      const start = timing === undefined ? 0 : performance.now()
      const admitted =
        timing === undefined
          ? read
          : Effect.suspend(() => {
              timing.messagesWaitMs += performance.now() - start
              return read
            })
      return steps.withPermit(first ? admitted : Effect.andThen(Effect.yieldNow, admitted))
    })
  /**
   * A page of a thread by `seq` alone, in steps. Each step goes on from the last `seq` read, so a message posted, changed or
   * removed meanwhile never doubles, hides or reorders another; a posted one joins an `asc` page that has room for it.
   */
  const pageOf = Effect.fnUntraced(function* (input: {
    readonly timing?: PageTiming | undefined
    readonly thread: string
    readonly fields: typeof messageFields
    readonly order: 'asc' | 'desc'
    readonly after: number
    readonly before: number
    readonly limit: number
  }) {
    const page: Array<Message> = []
    let { after, before } = input
    let step = firstStep
    while (page.length < input.limit) {
      const limit = Math.min(step, input.limit - page.length)
      const read = Effect.timed(
        messages(
          sql`SELECT ${input.fields} FROM messages WHERE thread_id = ${input.thread} AND seq > ${after} AND seq < ${before} ORDER BY seq ${sql.literal(input.order === 'asc' ? 'ASC' : 'DESC')} LIMIT ${limit}`,
          input.timing,
        ),
      )
      // A read that never needs a second step waits for nobody.
      const [took, rows] = yield* input.limit <= firstStep ? read : inTurn(page.length === 0, read, input.timing)
      page.push(...rows)
      const last = rows.at(-1)
      if (last === undefined || rows.length < limit) break
      if (input.order === 'asc') after = last.seq
      else before = last.seq
      step = Math.max(1, Math.min(limit * 2, largestStep, Math.floor((limit * stepMillis) / Math.max(Duration.toMillis(took), 0.01))))
    }

    return page
  })
  /**
   * A page that keeps only some of the messages it goes over, in steps of places instead of messages: "what did others
   * write since" passes over all the agent wrote, and as one statement it held the server for up to 4.1 s after a restart
   * (live, 2026-12-25). It ends at the message that was the newest when it began, as one statement would.
   */
  const foundOf = Effect.fnUntraced(function* (input: {
    readonly timing?: PageTiming | undefined
    readonly thread: string
    readonly cursor: number | undefined
    readonly order: 'asc' | 'desc'
    readonly limit: number
    readonly among?: SeqRange | undefined
    /** Ends a page that is not full after `soughtPlaces`, and gets the cursor that goes on from there. */
    readonly endsEarly?: ((next: number) => void) | undefined
    readonly read: (range: {
      readonly after: number
      readonly through: number
      readonly limit: number
    }) => Effect.Effect<ReadonlyArray<Message>, ThreadsStorageFailure>
  }) {
    const found = yield* sql<{ readonly seq: number | null }>`SELECT MAX(seq) AS seq FROM messages WHERE thread_id = ${input.thread}`.pipe(
      Effect.mapError(storageFailure),
    )
    const newest = Math.min(found[0]?.seq ?? 0, input.among?.upto ?? Number.MAX_SAFE_INTEGER)
    const oldest = input.among?.after ?? 0
    const page: Array<Message> = []
    // What is left to go over: the places past `after`, up to and with `through`.
    let after = input.order === 'asc' ? Math.max(oldest, input.cursor ?? 0) : oldest
    let through = input.order === 'asc' ? newest : Math.min(newest, (input.cursor ?? newest + 1) - 1)
    let step = firstStep
    let first = true
    let sought = 0
    while (page.length < input.limit && after < through) {
      if (input.endsEarly !== undefined && sought >= soughtPlaces) {
        input.endsEarly(input.order === 'asc' ? after : through + 1)
        break
      }
      const places = Math.min(step, through - after)
      sought += places
      const range = input.order === 'asc' ? { after, through: after + places } : { after: through - places, through }
      const read = Effect.timed(input.read({ ...range, limit: input.limit - page.length }))
      const [took, rows] = yield* inTurn(first, read, input.timing)
      first = false
      page.push(...rows)
      if (input.order === 'asc') after = range.through
      else through = range.after
      step = Math.max(1, Math.min(places * 2, widestStep, Math.floor((places * stepMillis) / Math.max(Duration.toMillis(took), 0.01))))
    }

    return page
  })
  /**
   * A page of what people wrote in a thread. Each such message opens a turn, so the kept turns name them all and only the
   * page's own messages are read; the author test alone read a thread to its start when a person wrote only its first
   * message (2026-12-25, live: 6.1 s for 25,211 messages, the server held). While the kept turns do not name them all yet,
   * the page goes over the messages in steps instead, `soughtPlaces` at most for a caller that takes `endsEarly`: a caller
   * is never told that a person wrote less than they did, and none waits for a whole history (live: 17.6 s for one page).
   */
  const writtenByPeople = (input: {
    readonly timing?: PageTiming | undefined
    readonly thread: string
    readonly cursor: number | undefined
    readonly order: 'asc' | 'desc'
    readonly limit: number
    readonly fields: typeof messageFields
    readonly among?: SeqRange | undefined
    readonly endsEarly?: ((next: number) => void) | undefined
  }) =>
    Effect.flatMap(Effect.mapError(turns.listsPeople(input.thread), storageFailure), listed => {
      const order = sql.literal(input.order === 'asc' ? 'ASC' : 'DESC')
      if (!listed)
        return foundOf({
          ...input,
          read: ({ after, through, limit }) =>
            messages(
              sql`SELECT ${input.fields} FROM messages WHERE thread_id = ${input.thread} AND seq > ${after} AND seq <= ${through} ${authorKey('human')} ORDER BY seq ${order} LIMIT ${limit}`,
              input.timing,
            ),
        })

      // `CROSS JOIN` keeps the turns outside: they come in order, so the read ends with the page.
      return messages(
        sql`SELECT ${input.fields} FROM (SELECT seq AS asked FROM thread_turns WHERE thread_id = ${input.thread})
          CROSS JOIN messages ON thread_id = ${input.thread} AND seq = asked
          WHERE asked ${input.order === 'asc' ? sql`> ${input.cursor ?? 0}` : sql`< ${input.cursor ?? Number.MAX_SAFE_INTEGER}`} ${amongKey(input.among, sql.literal('asked'))}
          ORDER BY asked ${order} LIMIT ${input.limit}`,
        input.timing,
      )
    })
  const updateThread = (thread: string, query: Effect.Effect<ReadonlyArray<unknown>, SqlError>) => Effect.flatMap(threads(query), oneThread(thread))

  /**
   * The project of a thread and what it hangs under: its link, the one kept when the thread above was deleted, or the thread
   * it was imported or forked from. Undefined for a thread nothing is known of; a source nothing is known of is no parent.
   */
  const stepUp = Effect.fnUntraced(function* (thread: string) {
    const [row] = yield* sql`SELECT COALESCE(t.project, k.project) AS project, COALESCE(l.parent_thread, k.parent_thread) AS parent,
          CASE WHEN l.thread_id IS NULL THEN k.kind ELSE l.kind END AS kind,
          json_extract(t.imported_from, '$.threadId') AS imported, json_extract(t.forked_from, '$.threadId') AS forked
        FROM (SELECT ${thread} AS id) a LEFT JOIN threads t ON t.id = a.id LEFT JOIN thread_links l ON l.thread_id = a.id
          LEFT JOIN thread_parents_kept k ON k.thread_id = a.id
        WHERE t.id IS NOT NULL OR k.thread_id IS NOT NULL`.pipe(Effect.flatMap(decodeStepsUp))
    if (row === undefined) return undefined
    const { project } = row
    if (row.parent !== null && row.kind !== null) return { project, parent: { thread: row.parent, kind: row.kind } }
    for (const { source, kind } of [
      { source: row.imported, kind: 'import' },
      { source: row.forked, kind: 'fork' },
    ]) {
      if (source === null) continue
      const known = yield* sql`SELECT id FROM threads WHERE id = ${source} UNION ALL SELECT thread_id FROM thread_parents_kept WHERE thread_id = ${source}`
      if (known.length > 0) return { project, parent: { thread: source, kind } }
    }

    return { project, parent: null }
  }, Effect.mapError(storageFailure))

  const getThread = (thread: string) => Effect.flatMap(threads(sql`SELECT ${threadFields} FROM threads WHERE id = ${thread}`), oneThread(thread))

  /**
   * Refuses a thread that does not exist, as `getThread` does, without reading its row: an imported thread's row holds the
   * id of every message it came with, megabytes for a long one, and a page read needs none of them.
   */
  const requireThread = (thread: string) =>
    sql`SELECT id FROM threads WHERE id = ${thread}`.pipe(
      Effect.mapError(storageFailure),
      Effect.flatMap(rows => (rows.length === 0 ? Effect.fail(threadNotFound(thread)) : Effect.void)),
    )

  /** The ids starting with `prefix`, for resolving the short id a list prints (`resolveIdPrefix`). */
  const threadIdsStartingWith = (prefix: string) =>
    sql`SELECT id FROM threads WHERE id >= ${prefix} AND id < ${prefix + '\uffff'}`.pipe(
      Effect.flatMap(decodeThreadIds),
      Effect.mapError(storageFailure),
      Effect.map(rows => rows.map(row => row.id)),
    )

  /**
   * One thread by the id a person can copy out of a list: the full id, or the unique prefix of at least
   * `minIdPrefix` characters. Reads take this; writes keep the exact id.
   */
  const resolveThread = (raw: string): Effect.Effect<Thread, ThreadNotFound | ThreadsStorageFailure> =>
    getThread(raw).pipe(
      Effect.catchTag('ThreadNotFound', () =>
        Effect.gen(function* () {
          const resolution = yield* resolveIdPrefix({ raw, candidates: threadIdsStartingWith })
          return yield* Match.valueTags(resolution, {
            Found: found => getThread(found.id),
            TooShort: short =>
              Effect.fail(
                new ThreadNotFound({
                  thread: short.prefix,
                  hint: `pass at least ${minIdPrefix} characters of the thread id, or the whole id that \`notre threads list --all\` prints`,
                }),
              ),
            Ambiguous: ambiguous =>
              Effect.fail(
                new ThreadNotFound({
                  thread: ambiguous.prefix,
                  hint: `${ambiguous.candidates.length} threads start with ${ambiguous.prefix} (${ambiguous.candidates.slice(0, 3).join(', ')}); pass more characters`,
                }),
              ),
            None: none => Effect.fail(threadNotFound(none.prefix)),
          })
        }),
      ),
    )

  /** Leaves out the forks linked with a kind that gets no row (`threads.unlistedKinds`); nothing while no plugin names one. */
  const unlistedClause = (kinds: ReadonlyArray<string> | undefined, thread: 'threads.id' | 't.id') =>
    kinds === undefined || kinds.length === 0
      ? []
      : [
          sql`(${sql.literal(thread.replace('.id', '.forked_from'))} IS NULL OR NOT EXISTS (SELECT 1 FROM thread_links kinds WHERE kinds.thread_id = ${sql.literal(thread)} AND kinds.kind IN ${sql.in(kinds)}))`,
        ]
  const listedT = (kinds: ReadonlyArray<string> | undefined) => sql.and(unlistedClause(kinds, 't.id'))

  const filter = (input: {
    readonly project?: string | undefined
    readonly projects?: ReadonlyArray<string> | undefined
    readonly includeArchived?: boolean | undefined
    readonly parent?: string | undefined
    readonly linkKind?: string | undefined
    readonly unlisted?: ReadonlyArray<string> | undefined
    readonly roots?: boolean | undefined
    readonly rootsPerProject?: boolean | undefined
    readonly startedBy?: ReadonlyArray<StartedByRef> | undefined
  }) =>
    sql.and([
      ...(input.project === undefined ? [] : [input.project === '' ? sql`threads.project IS NULL` : sql`threads.project = ${input.project}`]),
      ...(input.projects === undefined ? [] : [sql`threads.project IN ${sql.in(input.projects)}`]),
      // In the query, not after it: a page holds `limit` kept rows and its cursor follows them (multiplayer M77).
      ...(input.startedBy === undefined ? [] : [startedByClause(input.startedBy)]),
      ...(input.parent === undefined ? [] : [sql`threads.id IN (SELECT thread_id FROM thread_links WHERE parent_thread = ${input.parent})`]),
      ...(input.linkKind === undefined
        ? unlistedClause(input.unlisted, 'threads.id')
        : [sql`EXISTS (SELECT 1 FROM thread_links kinds WHERE kinds.thread_id = threads.id AND kinds.kind = ${input.linkKind})`]),
      // A child of an archived or missing parent stays a root: no opened row would ever read it. A list about projects
      // also draws a child whose parent is another project's (or none) as a row of its own: `IS` is null-safe both ways.
      // One whose parent somebody not asked for started is a root too: that parent is on no page of this list.
      ...(input.roots === true
        ? [
            sql`NOT EXISTS (SELECT 1 FROM thread_links JOIN threads AS parents ON parents.id = thread_links.parent_thread
                  WHERE thread_links.thread_id = threads.id AND ${sql.and([
                    sql`parents.archived_at IS NULL`,
                    ...(input.rootsPerProject === true ? [sql`parents.project IS threads.project`] : []),
                    ...(input.startedBy === undefined ? [] : [startedByClause(input.startedBy, 'parents.created_by')]),
                  ])})`,
          ]
        : []),
      sql`threads.temporary = 0`,
      ...(input.includeArchived === true ? [] : [sql`threads.archived_at IS NULL`]),
    ])

  /**
   * The rows one of `startedBy` started: the same id and installation (`null` or absent: this one), as `StartedBy.keeps`
   * reads them. A creator written before `installation` existed has none, so it reads as this installation's. `column` is
   * the creator under the threads row's name in the query; the `threads_by_creator` index covers both expressions.
   */
  const startedByClause = (
    startedBy: ReadonlyArray<StartedByRef>,
    column: 'threads.created_by' | 't.created_by' | 'parents.created_by' = 'threads.created_by',
  ) =>
    startedBy.length === 0
      ? sql`0 = 1`
      : sql.or(
          startedBy.map(
            ref =>
              sql`(json_extract(${sql.literal(column)}, '$.id') = ${ref.id} AND json_extract(${sql.literal(column)}, '$.installation') IS ${ref.installation ?? null})`,
          ),
        )

  /** The counts' and placements' creator filter over the `t` alias: every row when `startedBy` is absent. */
  const startedByOfT = (startedBy: ReadonlyArray<StartedByRef> | undefined) =>
    startedBy === undefined ? sql`1 = 1` : startedByClause(startedBy, 't.created_by')

  /** Whether somebody else wrote in a thread after a place in it, in the messages it refers to included. */
  const othersWrote = (input: {
    readonly thread: 's.thread_id' | 'k.thread_id' | 't.id'
    readonly after: 's.seq' | 'k.done_seq'
    readonly participant: string
  }) => {
    const thread = sql.literal(input.thread)
    const after = sql.literal(input.after)

    return sql`(EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = ${thread} AND m.seq > ${after} AND json_extract(m.author, '$.id') != ${input.participant})
      OR EXISTS (SELECT 1 FROM thread_shared h CROSS JOIN messages m ON m.thread_id = h.source AND m.seq > max(h.after_seq, ${after}) AND m.seq <= h.upto_seq
        WHERE h.thread_id = ${thread} AND h.upto_seq > ${after} AND json_extract(m.author, '$.id') != ${input.participant}))`
  }

  const writeLink = (input: ThreadLink & { readonly thread: string }) =>
    sql`INSERT INTO thread_links (thread_id, parent_thread, kind, seq, created_at)
      VALUES (${input.thread}, ${input.parent}, ${input.kind}, ${input.seq}, ${input.at})
      ON CONFLICT (thread_id) DO UPDATE SET parent_thread = excluded.parent_thread, kind = excluded.kind, seq = excluded.seq, created_at = excluded.created_at`

  /** The entry's words follow through a trigger (`searchMigrations`). */
  const indexEntry = (entry: SearchEntry) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text) VALUES (${entry.id}, ${entry.thread}, ${entry.kind}, ${entry.text})`
      if (entry.inserted === true) yield* sql`INSERT INTO thread_search_inserted (entry) SELECT rowid FROM thread_search_entries WHERE id = ${entry.id}`
    })

  const indexEntries = (entries: ReadonlyArray<SearchEntry>) => Effect.forEach(entries, entry => indexEntry(entry), { discard: true, concurrency: 1 })

  const entriesOfMessage = (message: NewMessage): ReadonlyArray<SearchEntry> => {
    const text = ThreadSearch.textOfParts(message.parts)
    return text.length === 0 ? [] : [{ id: message.id, thread: message.thread, kind: 'message', text, inserted: message.author.kind === 'service' }]
  }

  const insertThreadRow = (thread: Thread, sourceMessageIds: ReadonlyArray<string> = []) =>
    Effect.gen(function* () {
      const createdBy = yield* encodeParticipant(thread.createdBy)
      const forkedFrom = thread.forkedFrom === null ? null : yield* encodeFork(thread.forkedFrom)
      const importedFrom = thread.importedFrom === null ? null : yield* encodeImport(thread.importedFrom, sourceMessageIds)
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at, forked_from, imported_from, folder, temporary)
        VALUES (${thread.id}, ${thread.title}, ${thread.project}, ${createdBy}, ${thread.createdAt}, ${thread.updatedAt}, ${thread.archivedAt}, ${forkedFrom}, ${importedFrom}, ${thread.folder ?? null}, ${thread.temporary === true ? 1 : 0})`
    })

  const insertMessageRow = (message: NewMessage & { readonly seq: number }) =>
    Effect.gen(function* () {
      const parts = yield* encodeParts(message.parts)
      const author = yield* encodeParticipant(message.author)
      const onBehalfOf = message.onBehalfOf === null ? null : yield* encodeParticipant(message.onBehalfOf)
      const chain = message.chain === null ? null : yield* encodeChain(message.chain)
      yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
        VALUES (${message.id}, ${message.thread}, ${message.seq}, ${parts}, ${author}, ${onBehalfOf}, ${chain}, ${message.correlationId}, ${message.at})`
    })

  const searchReads = makeSearchReads({ sql, titleEntryId })

  return {
    getThread,
    requireThread,

    /** The threads whose exact id is one of `ids`, in one read; an id no row has is absent. */
    threadsOf: (ids: ReadonlyArray<string>) =>
      ids.length === 0 ? Effect.succeed<ReadonlyArray<Thread>>([]) : threads(sql`SELECT ${threadFields} FROM threads WHERE ${sql.in('id', ids)}`),

    resolveThread,

    /** Where `participant` last read `thread`; nothing when never. */
    seenOf: (input: { readonly thread: string; readonly participant: string }) =>
      sql<{
        readonly seq: number
        readonly seen_at: number
      }>`SELECT seq, seen_at FROM thread_seen WHERE thread_id = ${input.thread} AND participant = ${input.participant}`.pipe(
        Effect.map(rows => (rows[0] === undefined ? { seq: 0, at: null } : { seq: rows[0].seq, at: rows[0].seen_at })),
        Effect.mapError(storageFailure),
      ),

    /** Where `participant` last read each of `threads`, by thread id; a thread never read is absent. */
    seenOfMany: (input: { readonly threads: ReadonlyArray<string>; readonly participant: string }) =>
      input.threads.length === 0
        ? Effect.succeed(new Map<string, { readonly seq: number; readonly at: number }>())
        : sql<{
            readonly thread_id: string
            readonly seq: number
            readonly seen_at: number
          }>`SELECT thread_id, seq, seen_at FROM thread_seen WHERE participant = ${input.participant} AND ${sql.in('thread_id', input.threads)}`.pipe(
            Effect.map(rows => new Map(rows.map(row => [row.thread_id, { seq: row.seq, at: row.seen_at }] as const))),
            Effect.mapError(storageFailure),
          ),

    /** `participant`'s marks on each of `threads`, by thread id; a thread never marked is absent. */
    marksOfMany: (input: { readonly threads: ReadonlyArray<string>; readonly participant: string }) =>
      input.threads.length === 0
        ? Effect.succeed(new Map<string, ThreadMarks>())
        : sql<{
            readonly thread_id: string
            readonly pinned: number
            readonly done_seq: number | null
            readonly snoozed_until: number | null
            readonly order_at: number | null
          }>`SELECT thread_id, pinned, done_seq, snoozed_until, order_at FROM thread_marks WHERE participant = ${input.participant} AND ${sql.in('thread_id', input.threads)}`.pipe(
            Effect.map(
              rows =>
                new Map(
                  rows.map(
                    row =>
                      [row.thread_id, { pinned: row.pinned === 1, doneSeq: row.done_seq, snoozedUntil: row.snoozed_until, orderAt: row.order_at }] as const,
                  ),
                ),
            ),
            Effect.mapError(storageFailure),
          ),

    /** When `thread` was last written (a message, a rename, a move), or `null` when it is gone. */
    updatedAtOf: (thread: string) =>
      sql<{ readonly updated_at: number }>`SELECT updated_at FROM threads WHERE id = ${thread}`.pipe(
        Effect.map(rows => rows[0]?.updated_at ?? null),
        Effect.mapError(storageFailure),
      ),

    /** When each of `threads` was last written, by thread id; a thread that is gone is absent. */
    updatedAtOfMany: (threads: ReadonlyArray<string>) =>
      threads.length === 0
        ? Effect.succeed(new Map<string, number>())
        : sql<{
            readonly id: string
            readonly updated_at: number
          }>`SELECT id, updated_at FROM threads WHERE ${sql.in('id', threads)}`.pipe(
            Effect.map(rows => new Map(rows.map(row => [row.id, row.updated_at] as const))),
            Effect.mapError(storageFailure),
          ),

    /**
     * The thread `thread` was made from (`threads.link`), or `null` for a root, and whether its parent is in another
     * project (or only one has a project): one read, `IS` null-safe as the `rootsPerProject` filter is.
     */
    parentPlacementOf: (thread: string) =>
      sql<{ readonly parent: string | null; readonly parent_elsewhere: number }>`
        SELECT l.parent_thread AS parent,
          (l.parent_thread IS NOT NULL AND NOT (p.project IS t.project)) AS parent_elsewhere
        FROM threads t
        LEFT JOIN thread_links l ON l.thread_id = t.id
        LEFT JOIN threads p ON p.id = l.parent_thread
        WHERE t.id = ${thread}`.pipe(
        Effect.map(rows => ({
          parent: rows[0]?.parent ?? null,
          parentElsewhere: rows[0]?.parent_elsewhere === 1,
        })),
        Effect.mapError(storageFailure),
      ),

    /** The same for each of `threads`, by thread id: what a page of rows needs of where each one came from, in one read. */
    parentPlacementOfMany: (threads: ReadonlyArray<string>) =>
      threads.length === 0
        ? Effect.succeed(new Map<string, { readonly parent: string | null; readonly parentElsewhere: boolean }>())
        : sql<{
            readonly thread: string
            readonly parent: string | null
            readonly parent_elsewhere: number
          }>`SELECT t.id AS thread,
            l.parent_thread AS parent,
            (l.parent_thread IS NOT NULL AND NOT (p.project IS t.project)) AS parent_elsewhere
          FROM threads t
          LEFT JOIN thread_links l ON l.thread_id = t.id
          LEFT JOIN threads p ON p.id = l.parent_thread
          WHERE ${sql.in('t.id', threads)}`.pipe(
            Effect.map(rows => new Map(rows.map(row => [row.thread, { parent: row.parent, parentElsewhere: row.parent_elsewhere === 1 }] as const))),
            Effect.mapError(storageFailure),
          ),

    /** Which of `threads` store some of their messages in another thread (a fork): those read their pages the long way. */
    sharedOfMany: (threads: ReadonlyArray<string>) =>
      threads.length === 0
        ? Effect.succeed(new Set<string>())
        : sql<{ readonly thread_id: string }>`SELECT DISTINCT thread_id FROM thread_shared WHERE ${sql.in('thread_id', threads)}`.pipe(
            Effect.map(rows => new Set(rows.map(row => row.thread_id))),
            Effect.mapError(storageFailure),
          ),

    /** The unarchived threads made from each of `threads` (`threads.link`): how many a row's chevron counts when no plugin knows more. */
    childrenOf: (input: { readonly threads: ReadonlyArray<string>; readonly unlisted?: ReadonlyArray<string> | undefined }) =>
      sql<{ readonly thread: string; readonly parent: string }>`SELECT t.id AS thread, l.parent_thread AS parent
        FROM thread_links l JOIN threads t ON t.id = l.thread_id
        WHERE ${sql.in('l.parent_thread', input.threads)} AND t.archived_at IS NULL AND ${listedT(input.unlisted)}`.pipe(Effect.mapError(storageFailure)),

    /** The ids `counts` counts, archived ones included. */
    countedIds: (input: {
      readonly project: string | null
      readonly startedBy?: ReadonlyArray<StartedByRef> | undefined
      readonly unlisted?: ReadonlyArray<string> | undefined
    }) =>
      sql<{ readonly id: string }>`SELECT t.id AS id FROM threads t
        WHERE (${input.project} IS NULL OR t.project = ${input.project} OR (${input.project} = '' AND t.project IS NULL))
          AND ${startedByOfT(input.startedBy)} AND ${listedT(input.unlisted)}`.pipe(
        Effect.map(rows => rows.map(row => row.id)),
        Effect.mapError(storageFailure),
      ),

    /**
     * The thread list's counts for `participant`, over every thread (or `project`'s). Done counts the threads marked done
     * and the settled ones (no write at or after `settledBefore`); pinned wins over both. `answered` is the unread ones
     * that are not `moving` (still working or waiting). `hidden` are the ones the participant may not read: counted nowhere.
     */
    counts: (input: {
      readonly participant: string
      readonly project: string | null
      readonly settledBefore: number
      readonly moving: ReadonlyArray<string>
      readonly hidden: ReadonlyArray<string>
      readonly startedBy?: ReadonlyArray<StartedByRef> | undefined
      readonly unlisted?: ReadonlyArray<string> | undefined
    }) => {
      const creators = sql.and([
        startedByOfT(input.startedBy),
        ...unlistedClause(input.unlisted, 't.id'),
        ...(input.hidden.length === 0 ? [] : [sql`t.id NOT IN (SELECT value FROM json_each(${JSON.stringify(input.hidden)}))`]),
      ])
      const unread = sql`SELECT count(*) FROM thread_seen s JOIN threads t ON t.id = s.thread_id
            WHERE s.participant = ${input.participant} AND s.seq > 0 AND t.archived_at IS NULL AND t.temporary = 0 AND (${input.project} IS NULL OR t.project = ${input.project} OR (${input.project} = '' AND t.project IS NULL)) AND ${creators}
              AND t.newest_seq > s.seq
              AND ${othersWrote({ thread: 's.thread_id', after: 's.seq', participant: input.participant })}`
      return sql<{
        readonly all: number
        readonly archived: number
        readonly pinned: number
        readonly done: number
        readonly unread: number
        readonly answered: number
      }>`SELECT
          (SELECT count(*) FROM threads t WHERE t.archived_at IS NULL AND t.temporary = 0 AND (${input.project} IS NULL OR t.project = ${input.project} OR (${input.project} = '' AND t.project IS NULL)) AND ${creators}) AS "all",
          (SELECT count(*) FROM threads t WHERE t.archived_at IS NOT NULL AND t.temporary = 0 AND (${input.project} IS NULL OR t.project = ${input.project} OR (${input.project} = '' AND t.project IS NULL)) AND ${creators}) AS archived,
          (SELECT count(*) FROM thread_marks k JOIN threads t ON t.id = k.thread_id
            WHERE k.participant = ${input.participant} AND k.pinned = 1 AND t.archived_at IS NULL AND t.temporary = 0 AND (${input.project} IS NULL OR t.project = ${input.project} OR (${input.project} = '' AND t.project IS NULL)) AND ${creators}) AS pinned,
          (SELECT count(*) FROM threads t LEFT JOIN thread_marks k ON k.thread_id = t.id AND k.participant = ${input.participant}
            WHERE t.archived_at IS NULL AND t.temporary = 0 AND COALESCE(k.pinned, 0) = 0
              AND (${input.project} IS NULL OR t.project = ${input.project} OR (${input.project} = '' AND t.project IS NULL)) AND ${creators}
              AND (t.updated_at <= ${input.settledBefore}
                OR (k.done_seq IS NOT NULL
                  AND NOT ${othersWrote({ thread: 'k.thread_id', after: 'k.done_seq', participant: input.participant })}))) AS done,
          (${unread}) AS unread,
          (${unread} AND NOT ${sql.in('s.thread_id', input.moving)}) AS answered`.pipe(
        Effect.map(rows => ({
          all: rows[0]?.all ?? 0,
          archived: rows[0]?.archived ?? 0,
          pinned: rows[0]?.pinned ?? 0,
          done: rows[0]?.done ?? 0,
          unread: rows[0]?.unread ?? 0,
          answered: rows[0]?.answered ?? 0,
        })),
        Effect.mapError(storageFailure),
      )
    },

    /**
     * Every unarchived thread's placement facts for `participant` (or `project`'s), in one read: what `threads.facts`
     * reads per row for its marks, parent, settle and emptiness. Done holds until someone else posts after the mark.
     */
    placementRows: (input: {
      readonly participant: string
      readonly project: string | null
      readonly settledBefore: number
      readonly now: number
      readonly startedBy?: ReadonlyArray<StartedByRef> | undefined
      readonly threads?: ReadonlyArray<string> | undefined
      readonly unlisted?: ReadonlyArray<string> | undefined
    }) =>
      sql<{
        readonly id: string
        readonly parent: string | null
        readonly parent_elsewhere: number
        readonly pinned: number
        readonly done: number
        readonly snoozed_until: number | null
        readonly settled: number
        readonly newest_seq: number
      }>`SELECT t.id AS id, l.parent_thread AS parent,
          CASE WHEN l.parent_thread IS NULL THEN 0
            ELSE (SELECT p.project FROM threads p WHERE p.id = l.parent_thread) IS NOT t.project END AS parent_elsewhere,
          COALESCE(k.pinned, 0) AS pinned,
          (k.done_seq IS NOT NULL
            AND NOT ${othersWrote({ thread: 't.id', after: 'k.done_seq', participant: input.participant })}) AS done,
          CASE WHEN k.snoozed_until > ${input.now} THEN k.snoozed_until ELSE NULL END AS snoozed_until,
          (COALESCE(k.pinned, 0) = 0 AND t.updated_at <= ${input.settledBefore}) AS settled,
          t.newest_seq AS newest_seq
        FROM threads t
        LEFT JOIN thread_links l ON l.thread_id = t.id
        LEFT JOIN thread_marks k ON k.thread_id = t.id AND k.participant = ${input.participant}
        WHERE t.archived_at IS NULL AND t.temporary = 0 AND (${input.project} IS NULL OR t.project = ${input.project} OR (${input.project} = '' AND t.project IS NULL))
          AND ${startedByOfT(input.startedBy)}
          AND ${input.threads === undefined ? listedT(input.unlisted) : sql.in('t.id', input.threads)}`.pipe(
        Effect.map(rows =>
          rows.map(row => ({
            thread: row.id,
            parent: row.parent,
            pinned: row.pinned === 1,
            done: row.done === 1,
            snoozedUntil: row.snoozed_until,
            settled: row.settled === 1,
            empty: row.newest_seq === 0,
            newestSeq: row.newest_seq,
            state: 'idle' as const,
            waitingOn: '',
            inLine: false,
            wake: null,
            backgroundJobs: 0,
            waitReason: '',
            startedAt: null,
            endedAt: null,
            ...(row.parent_elsewhere === 1 ? { parentElsewhere: true as const } : {}),
          })),
        ),
        Effect.mapError(storageFailure),
      ),

    /** `participant`'s marks on `thread`: unpinned, not done and not snoozed when never marked. */
    marksOf: (input: { readonly thread: string; readonly participant: string }) =>
      sql<{
        readonly pinned: number
        readonly done_seq: number | null
        readonly snoozed_until: number | null
        readonly order_at: number | null
      }>`SELECT pinned, done_seq, snoozed_until, order_at FROM thread_marks WHERE thread_id = ${input.thread} AND participant = ${input.participant}`.pipe(
        Effect.map((rows): ThreadMarks => ({
          pinned: (rows[0]?.pinned ?? 0) === 1,
          doneSeq: rows[0]?.done_seq ?? null,
          snoozedUntil: rows[0]?.snoozed_until ?? null,
          orderAt: rows[0]?.order_at ?? null,
        })),
        Effect.mapError(storageFailure),
      ),

    /** Writes `participant`'s marks on `thread` whole: the caller merged what changed. */
    mark: (input: {
      readonly thread: string
      readonly participant: string
      readonly pinned: boolean
      readonly doneSeq: number | null
      readonly snoozedUntil: number | null
      readonly orderAt: number | null
    }) =>
      sql`INSERT INTO thread_marks (thread_id, participant, pinned, done_seq, snoozed_until, order_at) VALUES (${input.thread}, ${input.participant}, ${input.pinned ? 1 : 0}, ${input.doneSeq}, ${input.snoozedUntil}, ${input.orderAt})
        ON CONFLICT (thread_id, participant) DO UPDATE SET pinned = excluded.pinned, done_seq = excluded.done_seq, snoozed_until = excluded.snoozed_until, order_at = excluded.order_at`.pipe(
        Effect.asVoid,
        Effect.mapError(storageFailure),
      ),

    /** Puts `participant`'s place in `thread` at `seq`, back or forward: Mark unread is the one caller. */
    placeAt: (input: { readonly thread: string; readonly participant: string; readonly seq: number; readonly at: number }) =>
      sql`INSERT INTO thread_seen (thread_id, participant, seq, seen_at) VALUES (${input.thread}, ${input.participant}, ${input.seq}, ${input.at})
        ON CONFLICT (thread_id, participant) DO UPDATE SET seq = excluded.seq, seen_at = excluded.seen_at`.pipe(Effect.asVoid, Effect.mapError(storageFailure)),

    /** Moves `participant`'s place to the newest message of every unarchived thread they have unread (or `project`'s): how many moved. */
    seeAllUnread: (input: {
      readonly participant: string
      readonly project: string | null
      readonly at: number
      readonly unlisted?: ReadonlyArray<string> | undefined
    }) =>
      sql<{ readonly thread_id: string }>`UPDATE thread_seen AS s
        SET seq = (SELECT t.newest_seq FROM threads t WHERE t.id = s.thread_id), seen_at = ${input.at}
        WHERE s.participant = ${input.participant} AND s.seq > 0
          AND EXISTS (SELECT 1 FROM threads t WHERE t.id = s.thread_id AND t.archived_at IS NULL
            AND (${input.project} IS NULL OR t.project = ${input.project} OR (${input.project} = '' AND t.project IS NULL)) AND ${listedT(input.unlisted)})
          AND ${othersWrote({ thread: 's.thread_id', after: 's.seq', participant: input.participant })}
        RETURNING thread_id`.pipe(
        Effect.map(rows => rows.length),
        Effect.mapError(storageFailure),
      ),

    /** Moves `participant`'s place in `thread` forward to `seq`; an older seq leaves it where it is. */
    see: (input: { readonly thread: string; readonly participant: string; readonly seq: number; readonly at: number }) =>
      sql`INSERT INTO thread_seen (thread_id, participant, seq, seen_at) VALUES (${input.thread}, ${input.participant}, ${input.seq}, ${input.at})
        ON CONFLICT (thread_id, participant) DO UPDATE SET seq = MAX(seq, excluded.seq), seen_at = CASE WHEN excluded.seq > seq THEN excluded.seen_at ELSE seen_at END`.pipe(
        Effect.asVoid,
        Effect.mapError(storageFailure),
      ),

    createThread: (thread: Thread) =>
      Effect.gen(function* () {
        yield* insertThreadRow(thread)
        yield* indexEntry({ id: titleEntryId(thread.id), thread: thread.id, kind: 'title', text: thread.title })

        return thread
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** Creates a thread and its messages with the ids and seqs given (import and fork), in one transaction. */
    createThreadWithMessages: (input: {
      readonly thread: Thread
      readonly messages: ReadonlyArray<NewMessage & { readonly seq: number }>
      /** The link recorded with it: no list ever sees the thread without it. */
      readonly link?: ThreadLink | undefined
      /** The ids the messages of an imported thread had where they came from; kept in its row, in no answer. */
      readonly sourceMessageIds?: ReadonlyArray<string>
    }) =>
      Effect.gen(function* () {
        yield* insertThreadRow(input.thread, input.sourceMessageIds)
        if (input.link !== undefined) yield* writeLink({ thread: input.thread.id, ...input.link })
        yield* indexEntry({ id: titleEntryId(input.thread.id), thread: input.thread.id, kind: 'title', text: input.thread.title })
        for (const message of input.messages) {
          yield* insertMessageRow(message)
          yield* indexEntries(entriesOfMessage(message))
        }

        return input.thread
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** The threads of a set, most recently updated first, every one or the newest `limit`; the watch snapshot uses it. */
    listThreads: (input: {
      readonly project?: string
      readonly includeArchived?: boolean
      readonly limit?: number
      readonly unlisted?: ReadonlyArray<string>
    }) =>
      input.limit === undefined
        ? threads(sql`SELECT ${threadFields} FROM threads WHERE ${filter(input)} ORDER BY threads.updated_at DESC, threads.id DESC`)
        : threads(sql`SELECT ${threadFields} FROM threads WHERE ${filter(input)} ORDER BY threads.updated_at DESC, threads.id DESC LIMIT ${input.limit}`),

    /**
     * The ids of the children of `parent` the same filters keep, in no order and with no limit: what a read that needs
     * every matching child id first (`threads.list` with `failed`) starts from. The parent condition is written here,
     * not in `filter`, so the statement reads the children's links and never the whole table.
     */
    filteredChildIds: ({
      parent,
      ...rest
    }: {
      readonly parent: string
      readonly project?: string | undefined
      readonly projects?: ReadonlyArray<string> | undefined
      readonly includeArchived?: boolean | undefined
      readonly linkKind?: string | undefined
      readonly unlisted?: ReadonlyArray<string> | undefined
      readonly roots?: boolean | undefined
      readonly rootsPerProject?: boolean | undefined
      readonly startedBy?: ReadonlyArray<StartedByRef> | undefined
    }) =>
      sql<{
        readonly id: string
      }>`SELECT threads.id AS id FROM threads WHERE threads.id IN (SELECT thread_id FROM thread_links WHERE parent_thread = ${parent}) AND ${filter(rest)}`.pipe(
        Effect.map(rows => rows.map(row => row.id)),
        Effect.mapError(storageFailure),
      ),

    /** One keyset page: `next` is the cursor of the following page, null on the last one. */
    listThreadsPage: (input: {
      readonly project?: string | undefined
      readonly projects?: ReadonlyArray<string> | undefined
      readonly includeArchived?: boolean | undefined
      readonly parent?: string | undefined
      readonly linkKind?: string | undefined
      readonly unlisted?: ReadonlyArray<string> | undefined
      readonly roots?: boolean | undefined
      readonly rootsPerProject?: boolean | undefined
      readonly startedBy?: ReadonlyArray<StartedByRef> | undefined
      readonly ids?: ReadonlyArray<string> | undefined
      readonly limit: number
      readonly cursor?: string | undefined
    }) =>
      Effect.gen(function* () {
        const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor)
        if (input.cursor !== undefined && cursor === undefined) return yield* Effect.fail(invalidCursor(input.cursor))
        const after =
          cursor === undefined
            ? []
            : [sql`(threads.updated_at < ${cursor.updatedAt} OR (threads.updated_at = ${cursor.updatedAt} AND threads.id < ${cursor.id}))`]
        // Only these threads, by id: a page of a set the caller read first (`threads.list` with `failed`). Nothing when empty.
        const ids = input.ids === undefined ? [] : [input.ids.length === 0 ? sql`0 = 1` : sql`threads.id IN ${sql.in(input.ids)}`]
        // One extra row says whether another page exists without a COUNT.
        const rows = yield* threads(
          sql`SELECT ${threadFields} FROM threads WHERE ${sql.and([filter(input), ...ids, ...after])} ORDER BY threads.updated_at DESC, threads.id DESC LIMIT ${input.limit + 1}`,
        )

        const page = rows.slice(0, input.limit)
        const last = page.at(-1)
        return { threads: page, next: rows.length > input.limit && last ? encodeCursor(last) : null }
      }),

    /** The threads whose title or messages hold a word of the query, best first; without the index it reads their text. */
    searchThreads: (input: {
      readonly terms: ReadonlyArray<string>
      readonly words: ReadonlyArray<SearchWord>
      readonly indexed: boolean
      readonly limit: number
      readonly project?: string | undefined
      readonly includeArchived?: boolean | undefined
      readonly startedBy?: ReadonlyArray<StartedByRef> | undefined
      readonly asRedacted?: boolean | undefined
    }) =>
      searchReads
        .threads({
          ...input,
          // With `asRedacted`, an archived thread is searched once its segment is marked `shown_words`.
          filter:
            input.asRedacted === true
              ? sql.and([filter(input), sql`NOT EXISTS (SELECT 1 FROM thread_cold_messages cold WHERE cold.thread_id = threads.id AND cold.shown_words = 0)`])
              : filter(input),
        })
        .pipe(Effect.mapError(storageFailure)),

    /** The messages of one thread that hold a word of the query, best first; the text read is that of the best matches. */
    searchMessages: (input: {
      readonly thread: string
      readonly words: ReadonlyArray<SearchWord>
      readonly limit: number
      /** Where a fork's messages are stored, when not all are its own. */
      readonly among?: ReadonlyArray<Stretch> | undefined
    }) => searchReads.messages(input).pipe(Effect.mapError(storageFailure)),

    /** One page of a thread's searchable messages, newest first: `before` is the last `entry` of the previous page. */
    searchEntries: (input: { readonly thread: string; readonly before: number | undefined; readonly limit: number }) =>
      sql`SELECT rowid AS entry, id, text FROM thread_search_entries
          WHERE thread_id = ${input.thread} AND kind = 'message' AND ${input.before === undefined ? sql`1 = 1` : sql`rowid < ${input.before}`}
          ORDER BY rowid DESC LIMIT ${input.limit}`.pipe(Effect.flatMap(decodeSearchEntries), Effect.mapError(storageFailure)),

    /** `searchEntries` over one stretch of a thread, each with its message's seq. */
    searchEntriesAmong: (input: Stretch & { readonly before: number | undefined; readonly limit: number }) =>
      sql`SELECT e.rowid AS entry, e.id AS id, e.text AS text, m.seq AS seq FROM thread_search_entries e CROSS JOIN messages m ON m.id = e.id
          WHERE e.thread_id = ${input.thread} AND e.kind = 'message' AND ${input.before === undefined ? sql`1 = 1` : sql`e.rowid < ${input.before}`}
            AND m.seq > ${input.after} AND m.seq <= ${input.upto}
          ORDER BY e.rowid DESC LIMIT ${input.limit}`.pipe(Effect.flatMap(decodePlacedEntries), Effect.mapError(storageFailure)),

    /** These messages of a thread with their searchable text, in no order. */
    foundMessages: ({ thread, ids }: { readonly thread: string; readonly ids: ReadonlyArray<string> }) =>
      ids.length === 0
        ? Effect.succeed([])
        : sql`SELECT messages.id, messages.seq, messages.at, messages.author, thread_search_entries.text
              FROM thread_search_entries JOIN messages ON messages.id = thread_search_entries.id
              WHERE thread_search_entries.id IN ${sql.in(ids)} AND messages.thread_id = ${thread}`.pipe(
            Effect.flatMap(decodeFoundMessages),
            Effect.mapError(storageFailure),
          ),

    /** `foundMessages` by seq, as a fork names the messages of its source. */
    foundMessagesAt: ({ thread, seqs }: { readonly thread: string; readonly seqs: ReadonlyArray<number> }) =>
      seqs.length === 0
        ? Effect.succeed([])
        : sql`SELECT messages.id, messages.seq, messages.at, messages.author, thread_search_entries.text
              FROM messages JOIN thread_search_entries ON thread_search_entries.id = messages.id
              WHERE messages.thread_id = ${thread} AND messages.seq IN ${sql.in(seqs)}`.pipe(
            Effect.flatMap(decodeFoundMessages),
            Effect.mapError(storageFailure),
          ),

    /** One page of a thread's messages, newest first, with the bytes their parts take; the parts themselves stay unread. */
    messageSizes: (input: { readonly thread: string; readonly before: number | undefined; readonly limit: number; readonly among?: SeqRange | undefined }) =>
      sql`SELECT seq, octet_length(parts) AS bytes FROM messages
          WHERE thread_id = ${input.thread} AND ${input.before === undefined ? sql`1 = 1` : sql`seq < ${input.before}`} ${amongKey(input.among, sql.literal('seq'))}
          ORDER BY seq DESC LIMIT ${input.limit}`.pipe(Effect.flatMap(decodeMessageSizes), Effect.mapError(storageFailure)),

    /**
     * One page of a thread's messages that hold searchable text, newest first by seq: `text` and `author` (its kind) only
     * for the rows `pattern` matches, which is an escaped SQL LIKE over the entry's text. Without `pattern` every row of the
     * page carries its text for a JavaScript comparison. `seq` is returned for every row so the cursor moves past
     * non-matches.
     */
    findMessages: (input: {
      readonly thread: string
      readonly below: number | undefined
      readonly above: number | undefined
      readonly among?: SeqRange | undefined
      readonly pattern?: string | undefined
      readonly asRedacted?: boolean | undefined
      readonly limit: number
    }) => {
      const below = input.below === undefined ? sql.literal('') : sql`AND m.seq < ${input.below}`
      const above = input.above === undefined ? sql.literal('') : sql`AND m.seq > ${input.above}`
      const among = amongKey(input.among, sql.literal('m.seq'))
      const redacted = input.asRedacted === true
      const pageParts = redacted ? sql`, m.parts AS parts, instr(m.parts, '"redacted"') > 0 AS has_redacted` : sql``
      const partsColumn = redacted ? sql`, CASE WHEN page.has_redacted THEN page.parts END AS parts` : sql``
      // An owner finds what a background command stored, not only the words a reader is shown: the parts, for a service
      // message with `redacted` words only (its stored words are the ones the owner can read). Other rows carry none.
      const originalPage = redacted
        ? sql``
        : sql`, CASE WHEN json_extract(m.author, '$.kind') = 'service' AND instr(m.parts, '"redacted"') > 0 THEN m.parts END AS original`
      const originalColumn = redacted ? sql`` : sql`, page.original AS original`
      const textColumn = (pattern: string | undefined) =>
        pattern === undefined
          ? redacted
            ? sql`CASE WHEN page.has_redacted THEN NULL ELSE e.text END`
            : sql`e.text`
          : redacted
            ? sql`CASE WHEN page.has_redacted THEN NULL WHEN e.text LIKE ${pattern} ESCAPE '\\' THEN e.text END`
            : sql`CASE WHEN e.text LIKE ${pattern} ESCAPE '\\' THEN e.text END`
      const authorColumn = (pattern: string | undefined) =>
        pattern === undefined
          ? sql`page.author_kind`
          : redacted
            ? sql`CASE WHEN page.has_redacted THEN page.author_kind WHEN e.text LIKE ${pattern} ESCAPE '\\' THEN page.author_kind END`
            : sql`CASE WHEN page.original IS NOT NULL OR e.text LIKE ${pattern} ESCAPE '\\' THEN page.author_kind END`
      const read = (pattern: string | undefined) => sql`WITH page AS (
              SELECT m.id AS id, m.seq AS seq${pageParts}, json_extract(m.author, '$.kind') AS author_kind${originalPage}
              FROM messages m
              WHERE m.thread_id = ${input.thread} ${among} ${below} ${above}
                AND EXISTS (SELECT 1 FROM thread_search_entries e WHERE e.id = m.id AND e.kind = 'message')
              ORDER BY m.seq DESC LIMIT ${input.limit})
            SELECT page.id AS id, page.seq AS seq, ${textColumn(pattern)} AS text${partsColumn}${originalColumn}, ${authorColumn(pattern)} AS author
            FROM page JOIN thread_search_entries e ON e.id = page.id AND e.kind = 'message'
            ORDER BY page.seq DESC`

      return read(input.pattern).pipe(Effect.flatMap(decodeFindMessages), Effect.mapError(storageFailure))
    },

    /** The parts of these messages as they are stored, newest first: JSON the caller reads only where it has to. */
    storedParts: (input: { readonly thread: string; readonly seqs: ReadonlyArray<number> }) =>
      sql`SELECT id, seq, at, parts FROM messages WHERE thread_id = ${input.thread} AND seq IN ${sql.in(input.seqs)} ORDER BY seq DESC`.pipe(
        Effect.flatMap(decodeStoredParts),
        Effect.mapError(storageFailure),
      ),

    renameThread: (input: { readonly thread: string; readonly title: string; readonly at: number; readonly expectedTitle?: string | undefined }) =>
      Effect.gen(function* () {
        if (input.expectedTitle !== undefined) {
          const updated = yield* threads(
            sql`UPDATE threads SET title = ${input.title}
              WHERE id = ${input.thread} AND archived_at IS NULL AND title = ${input.expectedTitle}
              RETURNING ${threadFields}`,
          )
          const renamed = updated[0]
          if (renamed !== undefined) {
            yield* sql`UPDATE thread_search_entries SET text = ${input.title} WHERE id = ${titleEntryId(input.thread)}`
            return renamed
          }
          const current = yield* getThread(input.thread)
          if (current.archivedAt !== null) return yield* threadArchived(input.thread)
          return yield* new ThreadTitleChanged({
            thread: input.thread,
            title: current.title,
            message: `thread ${input.thread} is titled “${current.title}” now, not “${input.expectedTitle}”`,
            hint: 'Read the thread’s current title and retry if you still mean to rename it.',
          })
        }
        const current = yield* getThread(input.thread)
        if (current.archivedAt !== null) return yield* threadArchived(input.thread)
        const renamed = yield* updateThread(
          input.thread,
          sql`UPDATE threads SET title = ${input.title}, updated_at = ${input.at} WHERE id = ${input.thread} RETURNING ${threadFields}`,
        )
        yield* sql`UPDATE thread_search_entries SET text = ${input.title} WHERE id = ${titleEntryId(input.thread)}`

        return renamed
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** A folder for a thread that has none: one that already works in a folder keeps it (`ThreadProjectUnavailable`). */
    setProject: (input: { readonly thread: string; readonly project: string; readonly at: number }) =>
      Effect.gen(function* () {
        const current = yield* getThread(input.thread)
        if (current.archivedAt !== null) return yield* threadArchived(input.thread)
        if (current.project !== null && current.project !== input.project)
          return yield* new ThreadProjectUnavailable({
            project: input.project,
            message: `thread ${input.thread} already works in ${current.project}; a thread never moves`,
            hint: 'Start a new thread in that folder (page.thread.new { project }, or `notre threads new --project <path>`).',
          })
        return yield* updateThread(
          input.thread,
          sql`UPDATE threads SET project = ${input.project}, folder = NULL, updated_at = ${input.at} WHERE id = ${input.thread} RETURNING ${threadFields}`,
        )
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** `archivedAt: null` unarchives, and finds no thread once its purge began. Archiving twice keeps the first timestamp. */
    setArchived: (input: { readonly thread: string; readonly archivedAt: number | null; readonly at: number }) =>
      updateThread(
        input.thread,
        sql`UPDATE threads SET archived_at = ${input.archivedAt === null ? null : sql`COALESCE(archived_at, ${input.archivedAt})`}, updated_at = ${input.at}
          WHERE id = ${input.thread} ${input.archivedAt === null ? sql`AND NOT EXISTS (SELECT 1 FROM thread_purging p WHERE p.thread_id = threads.id)` : sql``}
          RETURNING ${threadFields}`,
      ),

    /** The thread, unless it is deleted or its purge began. */
    threadToKeep: (thread: string) =>
      Effect.flatMap(
        threads(sql`SELECT ${threadFields} FROM threads WHERE id = ${thread} AND NOT EXISTS (SELECT 1 FROM thread_purging p WHERE p.thread_id = threads.id)`),
        oneThread(thread),
      ),

    /**
     * Assigns the next per-thread seq in the same statement as the insert, so two writers can never share one.
     * `committed` runs once the outermost transaction commits, even when the writer is interrupted right then.
     * A draft whose `once` the thread already holds stores nothing, announces nothing and answers that message: the
     * write transaction is taken before the look-up, so two processes cannot both miss it. Null for a message sent on its own.
     */
    appendMessage: (
      draft: NewMessage & { readonly once: string | null },
      committed: (appended: { readonly message: Message; readonly thread: Thread }) => Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        const current = yield* getThread(draft.thread)
        if (current.archivedAt !== null) return yield* threadArchived(draft.thread)
        if (draft.once !== null) {
          const [stored] = yield* messages(
            sql`SELECT ${messageFields} FROM messages WHERE id = (SELECT message_id FROM message_once WHERE thread_id = ${draft.thread} AND once = ${draft.once})`,
          )
          if (stored) return stored
        }
        const parts = yield* encodeParts(draft.parts)
        const author = yield* encodeParticipant(draft.author)
        const onBehalfOf = draft.onBehalfOf === null ? null : yield* encodeParticipant(draft.onBehalfOf)
        const chain = draft.chain === null ? null : yield* encodeChain(draft.chain)
        const [inserted] = yield* messages(
          sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
            SELECT ${draft.id}, ${draft.thread},
              max(COALESCE(MAX(seq), 0), COALESCE((SELECT MAX(upto_seq) FROM thread_shared WHERE thread_id = ${draft.thread}), 0)) + 1, ${parts}, ${author}, ${onBehalfOf}, ${chain}, ${draft.correlationId}, ${draft.at}
            FROM messages WHERE thread_id = ${draft.thread}
            RETURNING ${messageFields}`,
        )
        const thread = yield* updateThread(draft.thread, sql`UPDATE threads SET updated_at = ${draft.at} WHERE id = ${draft.thread} RETURNING ${threadFields}`)
        if (!inserted) return yield* Effect.die('INSERT … RETURNING returned no row')
        if (draft.once !== null)
          yield* sql`INSERT INTO message_once (thread_id, once, message_id) VALUES (${draft.thread}, ${draft.once}, ${draft.id})
            ON CONFLICT (thread_id, once) DO UPDATE SET message_id = excluded.message_id`
        yield* indexEntries(entriesOfMessage({ ...draft, parts: inserted.parts }))
        yield* sql.afterCommit(committed({ message: inserted, thread }))

        return inserted
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** Records (or replaces) the parent of a thread. */
    link: (input: ThreadLink & { readonly thread: string }) =>
      Effect.gen(function* () {
        yield* getThread(input.thread)
        yield* getThread(input.parent)
        yield* writeLink(input)
      }).pipe(Effect.catchTag('SqlError', failStorage)),

    /** A thread's project and the thread above it, also when either is deleted; undefined when nothing is known of it. */
    stepUp,

    /** Which of `threads` are linked with one of `kinds`. */
    linkedAs: (input: { readonly threads: ReadonlyArray<string>; readonly kinds: ReadonlyArray<string> }) =>
      input.threads.length === 0 || input.kinds.length === 0
        ? Effect.succeed<ReadonlySet<string>>(new Set())
        : sql<{ readonly thread_id: string }>`SELECT thread_id FROM thread_links
            WHERE ${sql.in('thread_id', input.threads)} AND ${sql.in('kind', input.kinds)}`.pipe(
            Effect.map((rows): ReadonlySet<string> => new Set(rows.map(row => row.thread_id))),
            Effect.mapError(storageFailure),
          ),

    /** One thread with its recorded link, or undefined when it does not exist. */
    linkedThread: (thread: string) =>
      sql`SELECT ${joinedThreadFields}, thread_links.parent_thread AS link_parent, thread_links.kind AS link_kind, thread_links.seq AS link_seq
          FROM threads LEFT JOIN thread_links ON thread_links.thread_id = threads.id
          WHERE threads.id = ${thread}`.pipe(
        Effect.flatMap(decodeLinkedRows),
        Effect.mapError(storageFailure),
        Effect.map(rows => (rows[0] === undefined ? undefined : toLinked(rows[0]))),
      ),

    /**
     * Threads that may hang under `parent`: linked to it, forked from it or imported from it. The caller decides each
     * one's effective parent. Oldest first, and a thread's insert order decides between two recorded in the same
     * millisecond: `threads.tree` keeps the newest children, which the ids (random) would otherwise decide.
     */
    childCandidates: (parent: string) =>
      sql`SELECT ${joinedThreadFields}, thread_links.parent_thread AS link_parent, thread_links.kind AS link_kind, thread_links.seq AS link_seq
          FROM threads LEFT JOIN thread_links ON thread_links.thread_id = threads.id
          WHERE threads.temporary = 0 AND threads.id IN (
            SELECT thread_id FROM thread_links WHERE parent_thread = ${parent}
            UNION ALL SELECT id FROM threads WHERE json_extract(forked_from, '$.threadId') = ${parent}
            UNION ALL SELECT id FROM threads WHERE json_extract(imported_from, '$.threadId') = ${parent})
          ORDER BY threads.created_at ASC, threads.rowid ASC`.pipe(
        Effect.flatMap(decodeLinkedRows),
        Effect.mapError(storageFailure),
        Effect.map(rows => rows.map(toLinked)),
      ),

    /**
     * Message count and last seq per thread; a thread without messages is absent from the map. A stored message takes the
     * next seq and only the oldest ones ever move away, so the first and the last seq give the count: two index lookups
     * per thread instead of a walk over all its entries. Only an imported document with a seq left out counts too high.
     */
    messageCounts: (threads: ReadonlyArray<string>) =>
      threads.length === 0
        ? Effect.succeed(new Map<string, { readonly messages: number; readonly lastSeq: number }>())
        : sql`SELECT named.value AS thread_id,
              (SELECT MIN(seq) FROM messages WHERE thread_id = named.value) AS first_seq,
              (SELECT MAX(seq) FROM messages WHERE thread_id = named.value) AS last_seq
            FROM json_each(${JSON.stringify(threads)}) AS named`.pipe(
            Effect.flatMap(decodeCountRows),
            Effect.mapError(storageFailure),
            Effect.map(
              rows =>
                new Map(
                  rows.flatMap(row =>
                    row.first_seq === null || row.last_seq === null
                      ? []
                      : [[row.thread_id, { messages: row.last_seq - row.first_seq + 1, lastSeq: row.last_seq }] as const],
                  ),
                ),
            ),
          ),

    /** Of these threads, the ones with at least one message. */
    withMessages: (threads: ReadonlyArray<string>) =>
      threads.length === 0
        ? Effect.succeed<ReadonlySet<string>>(new Set())
        : sql`SELECT id FROM threads WHERE ${sql.in('id', threads)} AND newest_seq > 0`.pipe(
            Effect.flatMap(decodeThreadIds),
            Effect.mapError(storageFailure),
            Effect.map((rows): ReadonlySet<string> => new Set(rows.map(row => row.id))),
          ),

    /** The threads forked from `thread`, directly or through another fork, oldest first. A `+` before an id lets the index answer: it drops the column's type, which the indexed expression lacks. */
    forksOf: (thread: string) =>
      threads(
        sql`WITH RECURSIVE forks(id) AS (
              SELECT id FROM threads WHERE json_extract(forked_from, '$.threadId') = ${thread}
              UNION SELECT id FROM thread_purges WHERE forked_from IS NOT NULL AND json_extract(forked_from, '$.threadId') = ${thread}
              UNION SELECT threads.id FROM forks JOIN threads ON json_extract(threads.forked_from, '$.threadId') = +forks.id
              UNION SELECT g.id FROM forks JOIN thread_purges g ON json_extract(g.forked_from, '$.threadId') = +forks.id WHERE g.forked_from IS NOT NULL)
            SELECT ${threadFields} FROM threads WHERE id IN (SELECT id FROM forks) ORDER BY created_at ASC, id ASC`,
      ),

    /** The kind of link each of these threads was recorded with; a thread without a link is left out. */
    linkKindsOf: (threads: ReadonlyArray<string>) =>
      threads.length === 0
        ? Effect.succeed<ReadonlyMap<string, string>>(new Map())
        : sql`SELECT thread_id, kind FROM thread_links WHERE ${sql.in('thread_id', threads)}`.pipe(
            Effect.flatMap(decodeLinkKinds),
            Effect.mapError(storageFailure),
            Effect.map((rows): ReadonlyMap<string, string> => new Map(rows.map(row => [row.thread_id, row.kind]))),
          ),

    /**
     * The open forks lists leave out (`unlisted`) that belong to an open thread, where the fork or its thread is one of
     * `threads`. Such a fork has no row of its own, so what is decided about its thread holds for it as well.
     */
    unlistedForksOf: (input: { readonly threads: ReadonlyArray<string>; readonly unlisted: ReadonlyArray<string> }) =>
      input.threads.length === 0 || input.unlisted.length === 0
        ? Effect.succeed<ReadonlyArray<typeof UnlistedForkRow.Type>>([])
        : sql`SELECT l.thread_id, l.parent_thread, t.updated_at
              FROM thread_links l JOIN threads t ON t.id = l.thread_id JOIN threads p ON p.id = l.parent_thread
              WHERE (l.thread_id IN (SELECT value FROM json_each(${JSON.stringify(input.threads)}))
                  OR l.parent_thread IN (SELECT value FROM json_each(${JSON.stringify(input.threads)})))
                AND ${sql.in('l.kind', input.unlisted)}
                AND t.forked_from IS NOT NULL AND t.archived_at IS NULL AND p.archived_at IS NULL`.pipe(
            Effect.flatMap(decodeUnlistedForks),
            Effect.mapError(storageFailure),
          ),

    /** Archived threads archived at or before `before`, oldest archive first; `limit + 1` reads tell whether more exist. */
    archivedBefore: (input: { readonly before: number; readonly project?: string | undefined; readonly limit: number }) =>
      threads(
        sql`SELECT ${threadFields} FROM threads
            WHERE archived_at IS NOT NULL AND archived_at <= ${input.before} AND temporary = 0
              ${input.project === undefined ? sql`` : sql`AND project = ${input.project}`}
            ORDER BY archived_at ASC, id ASC LIMIT ${input.limit + 1}`,
      ),

    /** Threads still listed whose last write is at or before `before`: the settlement candidates, oldest write first. */
    idleSince: (input: { readonly before: number; readonly project?: string | undefined }) =>
      threads(
        sql`SELECT ${threadFields} FROM threads
            WHERE archived_at IS NULL AND temporary = 0 AND updated_at <= ${input.before}
              ${input.project === undefined ? sql`` : sql`AND project = ${input.project}`}
            ORDER BY updated_at ASC, id ASC`,
      ),

    /**
     * Unarchived threads nothing was ever sent in, with no write since `before` and pinned by nobody: the "Empty drafts"
     * the thread list folds away, which the sweep archives long before the idle threshold of a used thread.
     */
    emptySince: (input: { readonly before: number }) =>
      threads(
        sql`SELECT ${threadFields} FROM threads t
            WHERE t.archived_at IS NULL AND t.temporary = 0 AND t.updated_at <= ${input.before}
              AND t.newest_seq = 0
              AND NOT EXISTS (SELECT 1 FROM thread_marks k WHERE k.thread_id = t.id AND k.pinned = 1)
            ORDER BY t.updated_at ASC, t.id ASC`,
      ),

    temporaryThreads: () =>
      sql`SELECT id FROM threads WHERE temporary = 1`.pipe(
        Effect.flatMap(decodeThreadIds),
        Effect.mapError(storageFailure),
        Effect.map(rows => rows.map(row => row.id)),
      ),

    removeTemporary: (thread: string) =>
      Effect.gen(function* () {
        const known = yield* sql`SELECT id FROM threads WHERE id = ${thread} AND temporary = 1`
        if (known.length === 0) return false
        yield* sql`DELETE FROM thread_search_entries WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_links WHERE thread_id = ${thread} OR parent_thread = ${thread}`
        yield* sql`DELETE FROM messages WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM message_once WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_turns WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_turn_reads WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_turn_spans WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_marks WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_seen WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_folder_items WHERE thread_id = ${thread}`
        yield* sql`UPDATE threads SET forked_from = NULL WHERE json_extract(forked_from, '$.threadId') = ${thread}`
        yield* sql`UPDATE threads SET imported_from = NULL WHERE json_extract(imported_from, '$.threadId') = ${thread}`
        yield* sql`DELETE FROM threads WHERE id = ${thread}`

        return true
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /**
     * Whether the durable message queue holds work for a thread. The table belongs to the queue feature, so this probes
     * for it first: an installation without that migration has no queued work, and nothing breaks once it lands.
     */
    hasQueued: (thread: string) =>
      sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_queue'`.pipe(
        Effect.flatMap(rows =>
          rows.length === 0
            ? Effect.succeed(false)
            : sql`SELECT 1 AS found FROM message_queue WHERE thread_id = ${thread} LIMIT 1`.pipe(Effect.map(queued => queued.length > 0)),
        ),
        Effect.mapError(storageFailure),
      ),

    /**
     * Deletes an archived thread and everything only it still holds, in one transaction (the last step of `sharing`'s purge): its messages, its queue rows, its search
     * entries (FTS included) and its lineage links (as a child and as a parent); a fork still says where it came from. `purged: false` means it was unknown or
     * no longer archived: a purge never resurrects or deletes a live thread. Only the purge time and where it came from stay (`purgeOf`).
     */
    purge: (thread: string, at: number) =>
      Effect.gen(function* () {
        const known = yield* sql`SELECT id FROM threads WHERE id = ${thread}`
        const archived = known.length > 0 && (yield* sql`SELECT id FROM threads WHERE id = ${thread} AND archived_at IS NOT NULL`).length > 0
        if (!archived) return { purged: false, known: known.length > 0 }
        yield* sql`DELETE FROM thread_search_entries WHERE thread_id = ${thread}`
        const own = yield* stepUp(thread)
        yield* sql`INSERT OR REPLACE INTO thread_parents_kept (thread_id, parent_thread, kind, project)
          VALUES (${thread}, ${own?.parent?.thread ?? null}, ${own?.parent?.kind ?? null}, ${own?.project ?? null})`
        yield* sql`INSERT OR REPLACE INTO thread_parents_kept (thread_id, parent_thread, kind)
          SELECT thread_id, parent_thread, kind FROM thread_links WHERE parent_thread = ${thread}`
        yield* sql`DELETE FROM thread_links WHERE thread_id = ${thread} OR parent_thread = ${thread}`
        yield* sql`DELETE FROM messages WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM message_once WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_turns WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_turn_reads WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_turn_spans WHERE thread_id = ${thread}`
        yield* sql`DELETE FROM thread_folder_items WHERE thread_id = ${thread}`
        // What another thread says of where it came from stays: its agent reads its prompt and its session by that.
        yield* sql`INSERT OR REPLACE INTO thread_purges (id, purged_at, forked_from)
          SELECT id, ${at}, CASE WHEN imported_from IS NULL THEN forked_from END FROM threads WHERE id = ${thread}`
        yield* sql`DELETE FROM threads WHERE id = ${thread}`

        return { purged: true, known: true }
      }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage)),

    /** What stays of a purged thread, or null when it never was one (or went before purges were recorded). */
    purgeOf: (thread: string) =>
      sql`SELECT purged_at, forked_from FROM thread_purges WHERE id = ${thread}`.pipe(
        Effect.flatMap(decodePurges),
        Effect.map(([row]) => (row === undefined ? null : { deletedAt: row.purged_at, forkedFrom: row.forked_from })),
        Effect.mapError(storageFailure),
      ),

    /**
     * The nearest forks of a thread that stay, each with the last seq it has from it. One that is deleted, or being deleted,
     * is passed through: its own forks no longer find anything by way of it.
     */
    nearestForks: (thread: string) =>
      sql`WITH RECURSIVE below(id, upto, stays) AS (
            SELECT id, json_extract(forked_from, '$.seq'), NOT EXISTS (SELECT 1 FROM thread_purging p WHERE p.thread_id = threads.id)
              FROM threads WHERE json_extract(forked_from, '$.threadId') = ${thread}
            UNION SELECT id, json_extract(forked_from, '$.seq'), 0 FROM thread_purges
              WHERE forked_from IS NOT NULL AND json_extract(forked_from, '$.threadId') = ${thread}
            UNION SELECT t.id, MIN(below.upto, json_extract(t.forked_from, '$.seq')), NOT EXISTS (SELECT 1 FROM thread_purging p WHERE p.thread_id = t.id)
              FROM below JOIN threads t ON json_extract(t.forked_from, '$.threadId') = +below.id WHERE below.stays = 0
            UNION SELECT g.id, MIN(below.upto, json_extract(g.forked_from, '$.seq')), 0
              FROM below JOIN thread_purges g ON json_extract(g.forked_from, '$.threadId') = +below.id WHERE g.forked_from IS NOT NULL AND below.stays = 0)
          SELECT id, upto FROM below WHERE stays = 1 ORDER BY id`.pipe(Effect.flatMap(decodeForkEnds), Effect.mapError(storageFailure)),

    /**
     * What a page of rows needs of their messages, in one read: for each place named, whether someone other than
     * `participant` wrote one of the newest `factsPage` messages after it (role `unseen` or `done`), and whether the
     * thread holds any message at all (role `newest`). Bounded lookups only: each one is an index search that stops at
     * the limit, never a walk of the thread. Only a thread that holds its own messages is named here; a fork reads its
     * pages the long way, because its newest ones are rows of another thread.
     */
    factsMessages: (input: {
      readonly participant: string
      readonly places: ReadonlyArray<{ readonly thread: string; readonly role: 'unseen' | 'done' | 'newest'; readonly after: number }>
    }) =>
      input.places.length === 0
        ? Effect.succeed<ReadonlyArray<{ readonly thread: string; readonly role: string; readonly answered: number }>>([])
        : sql<{
            readonly thread: string
            readonly role: string
            readonly answered: number
          }>`
            WITH places AS (
              SELECT json_extract(value, '$.thread') AS thread_id,
                json_extract(value, '$.role') AS role,
                json_extract(value, '$.after') AS after_seq
              FROM json_each(${JSON.stringify(input.places)})
            )
            SELECT p.thread_id AS thread,
              p.role AS role,
              CASE p.role
                WHEN 'newest' THEN EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = p.thread_id)
                ELSE EXISTS (
                  SELECT 1 FROM (
                    SELECT json_extract(m.author, '$.id') AS author FROM messages m
                    WHERE m.thread_id = p.thread_id AND m.seq > p.after_seq
                    ORDER BY m.seq DESC LIMIT ${factsPage}
                  ) WHERE author <> ${input.participant}
                )
              END AS answered
            FROM places p`.pipe(Effect.mapError(storageFailure)),

    /**
     * The newest `limit` messages after `after`, newest first: what a bounded `messages.watch` open reads. `listMessages`'
     * cursor is the far end of a page (an upper bound for `desc`), so a page that starts at `after` needs its own read.
     */
    latestMessages: (input: { readonly thread: string; readonly after: number; readonly upto?: number | undefined; readonly limit: number }) =>
      pageOf({
        thread: input.thread,
        fields: messageFields,
        order: 'desc',
        after: input.after,
        before: before(input.upto === undefined ? undefined : { after: input.after, upto: input.upto }),
        limit: input.limit,
      }),

    /**
     * The seq of the message `before` places ahead of `message`, an id or a place in the thread (the thread's first when it
     * has fewer); undefined for an id the thread lacks and a place before its first message.
     */
    seqAhead: (input: { readonly thread: string; readonly message: string | number; readonly before: number }) =>
      sql`SELECT MIN(seq) AS seq FROM (
            SELECT seq FROM messages
            WHERE thread_id = ${input.thread} AND seq <= ${typeof input.message === 'number' ? input.message : sql`(SELECT seq FROM messages WHERE id = ${input.message} AND thread_id = ${input.thread})`}
            ORDER BY seq DESC LIMIT ${input.before + 1})`.pipe(
        Effect.flatMap(decodeSeqAhead),
        Effect.map(rows => rows[0]?.seq ?? undefined),
        Effect.mapError(storageFailure),
      ),

    /** One page. SQLite reads a limit under 1 as no limit at all, so a caller that passes one has a bug, not a page. */
    listMessages: (input: {
      readonly timing?: PageTiming | undefined
      readonly thread: string
      readonly cursor: number | undefined
      readonly order: 'asc' | 'desc'
      readonly limit: number
      /** Set only by a page that asks for one idempotency key (`messages.list`); every other read takes the thread. */
      readonly correlationId?: string | undefined
      readonly runIds?: ReadonlyArray<string> | undefined
      readonly extension?: string | undefined
      readonly comment?: string | undefined
      readonly author?: string | undefined
      readonly notBy?: string | undefined
      readonly within?: number | undefined
      /** Only the messages of this stretch, as a fork asks its source. */
      readonly among?: SeqRange | undefined
      /** Told how many places of the thread a filtered page went over, instead of the span. */
      readonly walked?: ((places: number) => void) | undefined
      /** Only what the view of this name in `MessageViews` keeps of each message. */
      readonly only?: 'brief' | 'authors' | undefined
      /** Called when a page of what people wrote ended before it was full or done, with the cursor that goes on. */
      readonly endsEarly?: ((next: number) => void) | undefined
    }) => {
      if (input.limit < 1) return Effect.die(new Error(`a page of messages takes a limit of 1 or more, not ${input.limit}`))
      const fields = input.only === undefined ? messageFields : input.only === 'brief' ? briefFields : authorFields
      const others = [input.correlationId, input.runIds, input.extension, input.comment, input.notBy, input.within]
      const filtered = others.some(filter => filter !== undefined)
      if (input.author === 'human' && !filtered) return writtenByPeople({ ...input, fields })
      if (input.author === undefined && !filtered)
        return pageOf({
          timing: input.timing,
          thread: input.thread,
          fields,
          order: input.order,
          after: Math.max(input.order === 'asc' ? (input.cursor ?? 0) : Number.MIN_SAFE_INTEGER, input.among?.after ?? Number.MIN_SAFE_INTEGER),
          before: Math.min(input.order === 'desc' ? (input.cursor ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER, before(input.among)),
          limit: input.limit,
        })

      const mark = markOf(input)
      const seq = mark === undefined ? seqKey(input) : sql.literal('mark')
      const kept = sql`${correlationKey(input.correlationId)} ${runKey(input.runIds, input.thread)} ${mark === undefined || mark === cardMark ? extensionKey(input.extension, input.thread) : sql.literal('')} ${mark === cardMark ? sql.literal('') : commentKey(input.comment, input.thread)} ${authorKey(input.author)} ${notByKey(input.notBy)} ${withinKey(input, mark === undefined ? sql.literal('seq') : seq)}`
      // CROSS JOIN keeps SQLite from starting at the messages: the marks lead, and each one finds its message by its place.
      const source =
        mark === undefined
          ? sql`messages`
          : sql`(SELECT seq AS mark FROM message_marks WHERE thread_id = ${input.thread} AND kind = ${mark}) CROSS JOIN messages ON seq = mark`
      const order = sql.literal(input.order === 'asc' ? 'ASC' : 'DESC')
      // An index names the few messages, or `within` bounds the walk: one statement reads no more than it has to.
      const read =
        walksThread(input) && input.within === undefined
          ? foundOf({
              ...input,
              endsEarly: undefined,
              read: ({ after, through, limit }) =>
                messages(
                  sql`SELECT ${fields} FROM messages WHERE thread_id = ${input.thread} AND seq > ${after} AND seq <= ${through} ${kept} ORDER BY seq ${order} LIMIT ${limit}`,
                  input.timing,
                ),
            })
          : messages(
              sql`SELECT ${fields} FROM ${source} WHERE thread_id = ${input.thread} AND ${seq} ${input.order === 'asc' ? sql`> ${input.cursor ?? 0}` : sql`< ${input.cursor ?? Number.MAX_SAFE_INTEGER}`} ${amongKey(input.among, seq)} ${kept} ORDER BY ${seq} ${order} LIMIT ${input.limit}`,
              input.timing,
            )

      return Effect.tap(read, rows => (walksThread(input) ? sayWalked(input, rows) : Effect.void))
    },

    /** Works out the turns reads found missing, until it is interrupted (`thread-turns.ts`). */
    fillTurns: turns.fillTurns,

    /** One row per turn of a thread, oldest first, without a message body (`thread-turns.ts`). */
    listTurns: (input: {
      readonly thread: string
      readonly from?: number | undefined
      readonly last?: number | undefined
      readonly words?: boolean | undefined
    }) => Effect.mapError(turns.listTurns(input), storageFailure),
  }
}

export type OwnStore = ReturnType<typeof makeOwnStore>

/** SQL for the threads plugin. Errors are the contract's: storage and row-shape failures become `ThreadsStorageFailure`. */
export const makeStore = (options: StoreOptions) => sharing({ sql: options.sql, store: makeOwnStore(options), storageFailure })

export type ThreadsStore = ReturnType<typeof makeStore>
