import type { NotificationEvent, ResolveEvent } from '@notrecode/runtime-contracts/notifications'
import type { Migration } from '@notrecode/storage'
import { rewriteInBatches, transaction } from '@notrecode/storage'
import { Effect, Match, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ParticipantRef } from '@notrecode/threads/contracts'
import {
  AttentionItem,
  attentionKinds,
  InboxAnchor,
  type InboxItem,
  InboxItemNotFound,
  InboxStorageFailure,
  ItemStatus,
  mailNoticeKind,
  needsYou,
  NotificationSource,
  RepeatedAsks,
} from './contracts.ts'
import { CenterModel, Notice } from './center/model.ts'
import { InboxSnooze, type InboxTab, type InboxView } from './center/storage-contract.ts'
import { NotificationResolution } from '@notrecode/runtime-contracts/notifications'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-inbox-items',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE inbox_items (
            id TEXT PRIMARY KEY,
            participant TEXT NOT NULL,
            participant_id TEXT NOT NULL,
            thread TEXT,
            run_id TEXT,
            kind TEXT NOT NULL,
            needs_you INTEGER NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            url TEXT,
            status TEXT NOT NULL,
            dedupe_key TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )`,
          // The inbox list is "needs you first, then newest": one index per filter covers that order.
          sql`CREATE INDEX inbox_items_order ON inbox_items (participant_id, needs_you DESC, created_at DESC, id DESC)`,
          sql`CREATE INDEX inbox_items_unread ON inbox_items (participant_id, status, needs_you DESC, created_at DESC)`,
          sql`CREATE INDEX inbox_items_by_thread ON inbox_items (participant_id, thread, status)`,
          sql`CREATE INDEX inbox_items_by_run ON inbox_items (run_id)`,
          // One row: the change cursor, monotonic across restarts so `inbox.watch` resumes from where it stopped.
          sql`CREATE TABLE inbox_state (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL)`,
          sql`INSERT INTO inbox_state (id, seq) VALUES (1, 0)`,
        ]),
      ),
    ),
  },
  {
    id: '002-inbox-source',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // JSON `{ kind, id }` of what produced a notification (a process, a command); null for every earlier row.
          sql`ALTER TABLE inbox_items ADD COLUMN source TEXT`,
        ]),
      ),
    ),
  },
  {
    id: '003-inbox-center',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE inbox_items RENAME TO legacy_inbox_items`
      yield* sql`CREATE TABLE inbox_items (
        id TEXT PRIMARY KEY, participant TEXT NOT NULL, participant_id TEXT NOT NULL, installation TEXT,
        thread TEXT, run_id TEXT, kind TEXT NOT NULL, needs_you INTEGER NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, url TEXT, source TEXT, status TEXT NOT NULL,
        dedupe_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        notice TEXT, producer_scope TEXT, producer TEXT, notice_kind TEXT, event_id TEXT, source_key TEXT,
        source_revision INTEGER, occurred_at INTEGER, group_key TEXT, material TEXT, detail TEXT,
        seen_at INTEGER, archived_at INTEGER, snooze TEXT, snoozed_until INTEGER,
        expires_at INTEGER, resolved_at INTEGER, resolution TEXT
      )`
      yield* sql`INSERT INTO inbox_items (rowid, id, participant, participant_id, installation, thread, run_id, kind,
          needs_you, title, body, url, source, status, dedupe_key, created_at, updated_at, seen_at)
        SELECT rowid, id, participant, participant_id, json_extract(participant, '$.installation'), thread, run_id, kind,
          needs_you, title, body, url, source, status, dedupe_key, created_at, updated_at,
          CASE WHEN status = 'read' THEN updated_at END FROM legacy_inbox_items ORDER BY rowid`
      yield* sql`DROP TABLE legacy_inbox_items`
      yield* sql`CREATE UNIQUE INDEX inbox_items_legacy_key ON inbox_items (json_array(installation), participant_id, dedupe_key) WHERE producer IS NULL`
      yield* sql`CREATE UNIQUE INDEX inbox_items_center_key ON inbox_items (json_array(installation), participant_id, producer_scope, producer, notice_kind, source_key) WHERE producer IS NOT NULL`
      yield* sql`CREATE INDEX inbox_items_order ON inbox_items (installation, participant_id, needs_you DESC, created_at DESC, id DESC)`
      yield* sql`CREATE INDEX inbox_items_unread ON inbox_items (installation, participant_id, status, needs_you DESC, created_at DESC)`
      yield* sql`CREATE INDEX inbox_items_by_thread ON inbox_items (installation, participant_id, thread, status)`
      yield* sql`CREATE INDEX inbox_items_by_run ON inbox_items (run_id)`
      yield* sql`CREATE INDEX inbox_items_by_source ON inbox_items (producer_scope, producer, notice_kind, source_key)`
      yield* sql`CREATE INDEX inbox_items_by_group ON inbox_items (installation, participant_id, group_key)`
      yield* sql`CREATE INDEX inbox_items_by_expiry ON inbox_items (expires_at) WHERE resolved_at IS NULL`
      yield* sql`CREATE INDEX inbox_items_by_snooze ON inbox_items (snoozed_until) WHERE snoozed_until IS NOT NULL`
      yield* sql`CREATE TABLE inbox_events (
        producer_scope TEXT NOT NULL, producer TEXT NOT NULL, kind TEXT NOT NULL, event_id TEXT NOT NULL,
        PRIMARY KEY (producer_scope, producer, kind, event_id)
      )`
      yield* sql`CREATE TABLE inbox_source_closures (
        producer_scope TEXT NOT NULL, producer TEXT NOT NULL, kind TEXT NOT NULL, source_key TEXT NOT NULL,
        recipient TEXT NOT NULL, revision INTEGER, closed_at INTEGER NOT NULL,
        PRIMARY KEY (producer_scope, producer, kind, source_key, recipient)
      )`
    }),
  },
  {
    id: '004-inbox-action-claims',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE inbox_items ADD COLUMN acted_event_id TEXT`).pipe(Effect.asVoid),
  },
  {
    // The tool a run row's approval waits on (`question`): the row offers the answers its `ApprovalView` declares.
    id: '005-inbox-waiting-on',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE inbox_items ADD COLUMN waiting_on TEXT`).pipe(Effect.asVoid),
  },
  {
    // The people who wrote in a thread: only they hear about its agents' finished and failed turns.
    id: '006-inbox-thread-writers',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE inbox_thread_writers (thread TEXT NOT NULL, participant TEXT NOT NULL, participant_id TEXT NOT NULL, installation TEXT)`
      yield* sql`CREATE UNIQUE INDEX inbox_thread_writers_key ON inbox_thread_writers (thread, participant_id, json_array(installation))`
    }),
  },
  {
    // Where a comment's row opens in its thread (multiplayer M27): the message or tool call its discussion hangs on, as JSON.
    id: '007-inbox-anchor',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE inbox_items ADD COLUMN anchor TEXT`).pipe(Effect.asVoid),
  },
  {
    // Who wrote what a mention or a reply row is about (multiplayer M37), as JSON: the row shows their picture.
    id: '008-inbox-from',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE inbox_items ADD COLUMN from_participant TEXT`).pipe(Effect.asVoid),
  },
  // Decisions are the only rows `needs_you` marks now (a mention, a reply and a failure no longer do); a ready notice
  // with actions is a decide ask. After the anchor and writer columns: the runner applies missing ids in list order.
  rewriteInBatches({
    id: '007-inbox-tabs-decisions',
    table: 'inbox_items',
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        sql`UPDATE inbox_items SET kind = 'needsApproval'
          WHERE rowid > ${after} AND rowid <= ${upTo} AND producer IS NOT NULL AND kind = 'finished'
            AND json_extract(notice, '$.severity') = 'ready' AND json_array_length(json_extract(notice, '$.actions')) > 0`.pipe(
          Effect.andThen(
            sql`UPDATE inbox_items SET needs_you = CASE WHEN kind = 'needsApproval' THEN 1 ELSE 0 END
                WHERE rowid > ${after} AND rowid <= ${upTo}`,
          ),
          Effect.asVoid,
        ),
      ),
  }),
  {
    // The rows auto-archive may still take, with all `nextArchiveAt` asks, the columns that are null here included: without them SQLite still reads each row whole.
    // migration-guard-allow: building it over the 15,041 rows of a busy installation takes 7 to 60 ms in memory (2026-12-24), once
    id: '009-inbox-waiting',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE INDEX inbox_items_waiting ON inbox_items (status, kind, needs_you, updated_at, created_at, archived_at, resolved_at, snooze, waiting_on)
        WHERE archived_at IS NULL AND resolved_at IS NULL AND snooze IS NULL AND waiting_on IS NULL`,
    ).pipe(Effect.asVoid),
  },
  {
    // The rows `pendingGroups` counts, already in the order of its groups and with every column it asks: nothing is sorted and no row is read.
    // migration-guard-allow: building it over the 15,041 rows of a busy installation takes about 50 ms (2026-12-24), once
    id: '010-inbox-pending-groups',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE INDEX inbox_items_pending ON inbox_items (installation, participant_id, thread, kind, notice_kind,
          (CASE WHEN notice_kind = 'questions.asked' THEN title END), (status = 'unread'), (seen_at IS NULL),
          status, seen_at, title, archived_at, resolved_at, expires_at, snooze, snoozed_until, created_at)
        WHERE archived_at IS NULL AND resolved_at IS NULL`,
    ).pipe(Effect.asVoid),
  },
  {
    // What a thread is asked about its rows: whether someone settled a notice there, holds an open one, or has a run waiting on a tool.
    // migration-guard-allow: two partial indexes over the 15,801 rows of a busy installation, short columns only, once
    id: '011-inbox-thread-notices',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE INDEX inbox_items_notices ON inbox_items (installation, participant_id, thread, resolved_at) WHERE notice IS NOT NULL`
      yield* sql`CREATE INDEX inbox_items_run_waits ON inbox_items (installation, participant_id, thread, waiting_on) WHERE waiting_on IS NOT NULL`
    }),
  },
]

const ParticipantJson = Schema.fromJsonString(ParticipantRef)
const SourceJson = Schema.fromJsonString(NotificationSource)
const NoticeJson = Schema.fromJsonString(Notice)
const SnoozeJson = Schema.fromJsonString(InboxSnooze)
const AnchorJson = Schema.fromJsonString(InboxAnchor)

const ItemRow = Schema.Struct({
  id: Schema.String,
  participant: ParticipantJson,
  thread: Schema.NullOr(Schema.String),
  run_id: Schema.NullOr(Schema.String),
  kind: Schema.Literals(attentionKinds),
  needs_you: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  url: Schema.NullOr(Schema.String),
  source: Schema.NullOr(SourceJson),
  status: ItemStatus,
  created_at: Schema.Number,
  updated_at: Schema.Number,
  notice: Schema.NullOr(NoticeJson),
  seen_at: Schema.NullOr(Schema.Number),
  archived_at: Schema.NullOr(Schema.Number),
  snooze: Schema.NullOr(SnoozeJson),
  expires_at: Schema.NullOr(Schema.Number),
  resolved_at: Schema.NullOr(Schema.Number),
  resolution: Schema.NullOr(NotificationResolution),
  source_revision: Schema.NullOr(Schema.Number),
  occurred_at: Schema.NullOr(Schema.Number),
  material: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
  waiting_on: Schema.NullOr(Schema.String),
  anchor: Schema.NullOr(AnchorJson),
  from_participant: Schema.NullOr(ParticipantJson),
})
type ItemRow = typeof ItemRow.Type

/** Active rows alike for a badge: one thread, kind and state, and for asks one question. `newest` is the last one's time. */
const PendingGroupRow = Schema.Struct({
  thread: Schema.NullOr(Schema.String),
  kind: Schema.Literals(attentionKinds),
  notice_kind: Schema.NullOr(Schema.String),
  ask: Schema.NullOr(Schema.String),
  unread: Schema.Number,
  unseen: Schema.Number,
  count: Schema.Number,
  newest: Schema.Number,
})

/** The question a repeated ask is folded on. Spelled as in the index `inbox_items_pending`, literals included: SQLite only reads the index's value then. */
const askedTitle = `(CASE WHEN notice_kind = '${RepeatedAsks.noticeKind}' THEN title END)`
const pendingGroup = `thread, kind, notice_kind, ${askedTitle}, (status = 'unread'), (seen_at IS NULL)`

const CursorRow = Schema.Struct({ seq: Schema.Number })
const IdRow = Schema.Struct({ id: Schema.String })
const DueRow = Schema.Struct({ due: Schema.NullOr(Schema.Number) })
const ClosureRow = Schema.Struct({ revision: Schema.NullOr(Schema.Int), closed_at: Schema.Int })

const decodeItems = Schema.decodeUnknownEffect(Schema.Array(ItemRow))
const decodePendingGroups = Schema.decodeUnknownEffect(Schema.Array(PendingGroupRow))
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(IdRow))
const decodeWriters = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ participant: ParticipantJson })))
const decodeCursor = Schema.decodeUnknownEffect(Schema.Array(CursorRow))
const decodeDue = Schema.decodeUnknownEffect(Schema.Array(DueRow))
const decodeClosures = Schema.decodeUnknownEffect(Schema.Array(ClosureRow))
const encodeParticipant = Schema.encodeEffect(ParticipantJson)
const encodeSource = Schema.encodeEffect(Schema.NullOr(SourceJson))
const encodeSnooze = Schema.encodeEffect(Schema.NullOr(SnoozeJson))
const encodeAnchor = Schema.encodeEffect(Schema.NullOr(AnchorJson))

const columns = `id, participant, thread, run_id, kind, needs_you, title, body, url, source, status, created_at, updated_at,
  notice, seen_at, archived_at, snooze, expires_at, resolved_at, resolution, source_revision, occurred_at, material, detail, waiting_on, anchor, from_participant`

const toItem = (row: ItemRow, now?: number): InboxItem => {
  const stored = toStoredItem(row, now)
  const item = row.waiting_on === null ? stored : { ...stored, waitingOn: row.waiting_on }
  const anchored = row.anchor === null ? item : { ...item, anchor: row.anchor }
  return row.from_participant === null ? anchored : { ...anchored, from: row.from_participant }
}

const toStoredItem = (row: ItemRow, now?: number): InboxItem => ({
  id: row.id,
  participant: row.participant,
  thread: row.thread,
  runId: row.run_id,
  kind: row.kind,
  needsYou: row.needs_you !== 0,
  title: row.title,
  body: row.body,
  url: row.url,
  source: row.source,
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  notification: row.notice,
  seenAt: row.seen_at,
  archivedAt: row.archived_at,
  snooze: row.snooze?._tag === 'Until' && now !== undefined && row.snooze.at <= now ? null : row.snooze,
  expiresAt: row.expires_at,
  resolvedAt: row.resolved_at ?? (now !== undefined && row.expires_at !== null && row.expires_at <= now ? row.expires_at : null),
  resolution: row.resolution ?? (now !== undefined && row.expires_at !== null && row.expires_at <= now ? 'expired' : null),
})

export class InboxStoreIdentity {
  static readonly recipientKey = (participant: ParticipantRef) => JSON.stringify([participant.installation, participant.id])

  static readonly itemNotFound = (ids: ReadonlyArray<string>) =>
    new InboxItemNotFound({
      ids,
      // A command, not the operation id: `notre inbox --status all` is what lists the ids this caller may mark read.
      hint: 'Run `notre inbox --status all` for the ids in your inbox; an id from another participant is not yours to read.',
    })
}
const sourceKey = (event: { readonly dedupeKey?: string; readonly eventId?: string }) =>
  event.dedupeKey === undefined ? JSON.stringify(['event', event.eventId]) : JSON.stringify(['dedupe', event.dedupeKey])

const storageFailure = (error: unknown): InboxStorageFailure =>
  error instanceof InboxStorageFailure
    ? error
    : new InboxStorageFailure({
        message: `inbox storage failed: ${String(error)}`,
        hint: 'check that the database file is writable and not held by another process, then retry',
      })

export interface InboxChange {
  readonly item: InboxItem
  readonly cursor: number
}

export interface InboxRemoval {
  readonly id: string
  readonly cursor: number
}

export interface NewItem {
  readonly item: AttentionItem
  /** Unique per recipient and source, so a repeated observation updates one row instead of adding another. */
  readonly dedupeKey: string
}

export interface ItemFilter {
  readonly participant: ParticipantRef
  readonly status: 'unread' | 'all'
  readonly view?: InboxView | undefined
  readonly thread?: string | undefined
  readonly kind?: string | undefined
  readonly severity?: NotificationEvent['severity'] | undefined
  readonly subject?: string | undefined
  readonly now: number
  /**
   * The `answered` view's kinds: the registered kinds that declare decisions (M68). Only a row of such a kind left with
   * none was answered; a question or a failure with nothing to press closes the same way and was never a request.
   */
  readonly answerable?: ReadonlyArray<{ readonly producer: string; readonly kind: string }> | undefined
}

export interface ListFilter extends ItemFilter {
  readonly limit?: number | undefined
  readonly cursor?: string | undefined
  /** Only the live rows still unread or never seen: all the counts are made of, however long the kept history is. */
  readonly pending?: boolean | undefined
}

export type RecipientChange =
  | { readonly _tag: 'Seen' | 'Read' | 'Unread' | 'Archive' | 'Unarchive' }
  | { readonly _tag: 'Snooze'; readonly snooze: InboxSnooze | null }

interface Projection {
  readonly participant: ParticipantRef
  readonly event: NotificationEvent
}

interface AcceptedChange extends InboxChange {
  readonly alert: boolean
}

/** SQL for the inbox plugin. Every failure is the contract's `InboxStorageFailure`; item rows decode with their Schema. */
export const makeStore = (options: { readonly sql: SqlClient.SqlClient }) => {
  const sql = options.sql

  const atomically = <A, E>(effect: Effect.Effect<A, E>) =>
    transaction(effect).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))

  /** Like `atomically`, but keeps a typed not-found failure instead of flattening it into a storage failure. */
  const atomicallyTyped = <A, E>(effect: Effect.Effect<A, E>) =>
    transaction(effect).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(error => (error instanceof InboxItemNotFound ? error : storageFailure(error))),
    )

  const nextCursor: Effect.Effect<number, InboxStorageFailure> = Effect.map(
    Effect.mapError(
      Effect.flatMap(sql`UPDATE inbox_state SET seq = seq + 1 WHERE id = 1 RETURNING seq`, rows => decodeCursor(rows)),
      storageFailure,
    ),
    decoded => decoded[0]?.seq ?? 0,
  )

  const currentCursor: Effect.Effect<number, InboxStorageFailure> = Effect.map(
    Effect.mapError(
      Effect.flatMap(sql`SELECT seq FROM inbox_state WHERE id = 1`, rows => decodeCursor(rows)),
      storageFailure,
    ),
    decoded => decoded[0]?.seq ?? 0,
  )

  const ownedBy = (participant: ParticipantRef) => sql`participant_id = ${participant.id} AND installation IS ${participant.installation}`
  const active = (now: number) => sql`archived_at IS NULL AND resolved_at IS NULL AND (expires_at IS NULL OR expires_at > ${now})
    AND (snooze IS NULL OR snoozed_until <= ${now})`

  const tabWhere = (tab: InboxTab) => {
    if (tab === 'for-you') return sql`(kind IN ('mentioned', 'replied') OR (kind = 'notification' AND notice_kind = ${mailNoticeKind}))`
    if (tab === 'needs-action') return sql`kind = 'needsApproval'`
    return sql`(kind IN ('failed', 'finished') OR (kind = 'notification' AND (notice_kind IS NULL OR notice_kind <> ${mailNoticeKind})))`
  }

  const where = (filter: ListFilter) => {
    const view = filter.view ?? filter.status
    return sql.and([
      ownedBy(filter.participant),
      ...(view === 'unread' ? [sql`status = 'unread'`, active(filter.now)] : []),
      ...(view === 'needs-you' ? [sql`needs_you = 1`, active(filter.now)] : []),
      ...(view === 'for-you' || view === 'needs-action' || view === 'agents' ? [tabWhere(view), active(filter.now)] : []),
      ...(view === 'archived' ? [sql`archived_at IS NOT NULL`] : []),
      // Closed as resolved with no action left: the producer rewrote the row into its outcome before closing it (M68).
      // Only a kind that declares decisions: a closed question or a recovered failure has no action either.
      ...(view === 'answered'
        ? [
            tabWhere('needs-action'),
            (filter.answerable ?? []).length === 0
              ? sql`0`
              : sql.or((filter.answerable ?? []).map(entry => sql`(producer = ${entry.producer} AND notice_kind = ${entry.kind})`)),
            sql`archived_at IS NULL AND resolved_at IS NOT NULL AND resolution = 'resolved' AND notice IS NOT NULL
        AND json_array_length(notice, '$.actions') = 0`,
          ]
        : []),
      ...(view === 'snoozed'
        ? [
            sql`archived_at IS NULL AND resolved_at IS NULL AND (expires_at IS NULL OR expires_at > ${filter.now})
        AND snooze IS NOT NULL AND (snoozed_until IS NULL OR snoozed_until > ${filter.now})`,
          ]
        : []),
      ...(filter.pending === true ? [active(filter.now), sql`(status = 'unread' OR seen_at IS NULL)`] : []),
      ...(filter.thread === undefined ? [] : [sql`thread = ${filter.thread}`]),
      ...(filter.kind === undefined ? [] : [sql`coalesce(notice_kind, kind) = ${filter.kind}`]),
      ...(filter.severity === undefined ? [] : [sql`json_extract(notice, '$.severity') = ${filter.severity}`]),
      ...(filter.subject === undefined ? [] : [sql`json_extract(notice, '$.subject.id') = ${filter.subject}`]),
      ...(filter.cursor === undefined
        ? []
        : [
            sql`(needs_you, created_at, rowid) <
        (SELECT needs_you, created_at, rowid FROM inbox_items WHERE id = ${filter.cursor} AND ${ownedBy(filter.participant)})`,
          ]),
    ])
  }

  // Insertion order, not the id: two items written in the same millisecond (a fixed clock in a recording) would
  // otherwise be ordered by their random id, so the same session listed differently every run.
  const order = sql.literal('ORDER BY needs_you DESC, created_at DESC, rowid DESC')

  const selectItems = (filter: ListFilter) =>
    Effect.flatMap(
      filter.limit === undefined
        ? sql`SELECT ${sql.literal(columns)} FROM inbox_items WHERE ${where(filter)} ${order}`
        : sql`SELECT ${sql.literal(columns)} FROM inbox_items WHERE ${where(filter)} ${order} LIMIT ${filter.limit}`,
      rows => Effect.map(decodeItems(rows), decoded => decoded.map(row => toItem(row, filter.now))),
    )

  const rowFor = (participant: ParticipantRef, id: string) =>
    Effect.flatMap(sql`SELECT ${sql.literal(columns)} FROM inbox_items WHERE id = ${id} AND ${ownedBy(participant)}`, decodeItems)

  const changeClause = (change: RecipientChange, now: number) =>
    Match.valueTags(change, {
      Seen: () => Effect.succeed({ set: sql`seen_at = ${now}`, guard: sql`seen_at IS NULL` }),
      Read: () => Effect.succeed({ set: sql`status = 'read'`, guard: sql`status = 'unread'` }),
      Unread: () => Effect.succeed({ set: sql`status = 'unread'`, guard: sql`status = 'read'` }),
      Archive: () => Effect.succeed({ set: sql`archived_at = ${now}`, guard: sql`archived_at IS NULL` }),
      Unarchive: () => Effect.succeed({ set: sql`archived_at = NULL`, guard: sql`archived_at IS NOT NULL` }),
      Snooze: snoozed =>
        Effect.map(encodeSnooze(snoozed.snooze), snooze => ({
          set: sql`snooze = ${snooze}, snoozed_until = ${snoozed.snooze?._tag === 'Until' ? snoozed.snooze.at : null}`,
          guard: sql`snooze IS NOT ${snooze}`,
        })),
    })

  const changeOf = (row: ItemRow, now: number) => Effect.map(nextCursor, cursor => ({ item: toItem(row, now), cursor }))

  const appendEvent = (producerScope: string, event: NotificationEvent) => sql`INSERT OR IGNORE INTO inbox_events
    (producer_scope, producer, kind, event_id) VALUES (${producerScope}, ${event.producer}, ${event.kind}, ${event.eventId}) RETURNING event_id`

  const project = (producerScope: string, projection: Projection, now: number) =>
    Effect.gen(function* () {
      const event = projection.event
      const participant = projection.participant
      const key = sourceKey(event)
      const match = sql`producer_scope = ${producerScope} AND producer = ${event.producer} AND notice_kind = ${event.kind} AND source_key = ${key}`
      const closures = yield* Effect.flatMap(
        sql`SELECT revision, closed_at FROM inbox_source_closures
      WHERE producer_scope = ${producerScope} AND producer = ${event.producer} AND kind = ${event.kind} AND source_key = ${key}
        AND recipient IN ('', ${InboxStoreIdentity.recipientKey(participant)})`,
        decodeClosures,
      )
      if (
        closures.some(closure =>
          closure.revision === null ? event.occurredAt <= closure.closed_at : event.sourceRevision === undefined || event.sourceRevision <= closure.revision,
        )
      )
        return undefined
      const [prior] = yield* Effect.flatMap(sql`SELECT ${sql.literal(columns)} FROM inbox_items WHERE ${match} AND ${ownedBy(participant)}`, decodeItems)
      if (
        prior !== undefined &&
        (prior.source_revision !== null
          ? event.sourceRevision === undefined || event.sourceRevision <= prior.source_revision
          : event.sourceRevision === undefined && event.occurredAt < (prior.occurred_at ?? 0))
      )
        return undefined
      if (prior?.resolved_at != null && event.sourceRevision === undefined && event.occurredAt <= prior.resolved_at) return undefined
      const fingerprint = CenterModel.fingerprints(event)
      const material = prior?.material !== fingerprint.material
      const reopening = prior?.resolved_at != null || (prior?.expires_at != null && prior.expires_at <= now)
      const changed = reopening || prior?.detail !== fingerprint.detail
      const notice = yield* Schema.encodeEffect(NoticeJson)(CenterModel.noticeOf(event))
      const kind = CenterModel.attentionFor(event.severity, event.actions)
      const id = prior?.id ?? WallClock.randomId()
      const archived = material || reopening ? null : (prior?.archived_at ?? null)
      const resetSnooze = material && prior?.snooze?._tag === 'UntilChange'
      const status = material || reopening ? 'unread' : (prior?.status ?? 'unread')
      if (prior === undefined) {
        const encoded = yield* encodeParticipant(participant)
        yield* sql`INSERT INTO inbox_items (id, participant, participant_id, installation, kind, needs_you, title, body, status, created_at, updated_at)
        VALUES (${id}, ${encoded}, ${participant.id}, ${participant.installation}, ${kind}, ${needsYou(kind) ? 1 : 0}, ${event.title}, ${event.body}, ${status}, ${now}, ${now})`
      }
      const [row] = yield* Effect.flatMap(
        sql`UPDATE inbox_items SET thread = ${event.subject.thread ?? null}, kind = ${kind}, needs_you = ${needsYou(kind) ? 1 : 0},
      title = ${event.title}, body = ${event.body}, url = ${event.url ?? null}, status = ${status}, updated_at = ${now}, notice = ${notice},
      producer_scope = ${producerScope}, producer = ${event.producer}, notice_kind = ${event.kind}, event_id = ${event.eventId}, source_key = ${key},
      source_revision = ${event.sourceRevision ?? null}, occurred_at = ${event.occurredAt}, group_key = ${event.groupKey}, material = ${fingerprint.material}, detail = ${fingerprint.detail},
      archived_at = ${archived}, snooze = CASE WHEN ${resetSnooze ? 1 : 0} THEN NULL ELSE snooze END,
      expires_at = ${event.expiresAt ?? null}, resolved_at = NULL, resolution = NULL WHERE id = ${id} RETURNING ${sql.literal(columns)}`,
        decodeItems,
      )

      if (row === undefined) return undefined
      const alert =
        changed &&
        archived === null &&
        (event.expiresAt === undefined || event.expiresAt > now) &&
        (row.snooze === null || (row.snooze._tag === 'Until' && row.snooze.at <= now))
      return { ...(yield* changeOf(row, now)), alert } satisfies AcceptedChange
    })

  return {
    /** Rows in the order the inbox screen shows them, one page. */
    list: (filter: ListFilter) => Effect.mapError(selectItems(filter), storageFailure),

    /**
     * How many rows the filter keeps on each of these threads, in one grouped read: what a thread row's "N notified"
     * counts (`threads.facts`), without a list read per row.
     */
    countByThread: (filter: ListFilter, threads: ReadonlyArray<string>) =>
      threads.length === 0
        ? Effect.succeed<ReadonlyMap<string, number>>(new Map())
        : sql<{ readonly thread: string; readonly count: number }>`
            SELECT thread, COUNT(*) AS count FROM inbox_items
            WHERE ${where({ ...filter, thread: undefined, cursor: undefined, limit: undefined })} AND ${sql.in('thread', threads)}
            GROUP BY thread`.pipe(
            Effect.mapError(storageFailure),
            Effect.map(rows => new Map(rows.map(row => [row.thread, row.count] as const))),
          ),

    /**
     * The active rows a badge counts, grouped so no row is read whole: an inbox keeps thousands of finished runs nobody
     * marked read, and every badge asks (`inbox.counts`, `inbox.threadBadges`). A repeated ask keeps its question, so the caller folds it.
     */
    pendingGroups: (filter: ListFilter) =>
      sql`SELECT thread, kind, notice_kind, ${sql.literal(askedTitle)} AS ask, (status = 'unread') AS unread, (seen_at IS NULL) AS unseen,
          COUNT(*) AS count, MAX(created_at) AS newest
        FROM inbox_items INDEXED BY inbox_items_pending
        WHERE ${where({ ...filter, status: 'all', pending: true, cursor: undefined, limit: undefined })}
        GROUP BY ${sql.literal(pendingGroup)}`.pipe(
        Effect.flatMap(decodePendingGroups),
        Effect.mapError(storageFailure),
        Effect.map(rows =>
          rows.map(row => ({
            thread: row.thread,
            kind: row.kind,
            title: row.ask ?? '',
            createdAt: row.newest,
            notification: row.notice_kind === null ? null : { kind: row.notice_kind },
            unread: row.unread !== 0,
            unseen: row.unseen !== 0,
            count: row.count,
          })),
        ),
      ),

    /** The rows and the cursor they reflect, read in one transaction so a watcher can drop every change it already has. */
    snapshot: (filter: ItemFilter) =>
      atomically(
        Effect.gen(function* () {
          const cursor = yield* currentCursor
          const items = yield* selectItems(filter)

          return { items, cursor }
        }),
      ),

    match: (filter: ItemFilter, id: string) =>
      Effect.map(
        Effect.mapError(
          Effect.flatMap(sql`SELECT ${sql.literal(columns)} FROM inbox_items WHERE id = ${id} AND ${where(filter)}`, decodeItems),
          storageFailure,
        ),
        rows => (rows[0] === undefined ? undefined : toItem(rows[0], filter.now)),
      ),

    get: (participant: ParticipantRef, id: string, now: number) =>
      Effect.map(Effect.mapError(rowFor(participant, id), storageFailure), rows => (rows[0] === undefined ? undefined : toItem(rows[0], now))),

    getByEvent: (
      participant: ParticipantRef,
      event: { readonly producer: string; readonly kind: string; readonly kindVersion: number; readonly eventId: string; readonly subjectId: string },
      now: number,
    ) =>
      Effect.map(
        Effect.mapError(
          Effect.flatMap(
            sql`SELECT ${sql.literal(columns)} FROM inbox_items WHERE ${ownedBy(participant)}
            AND producer = ${event.producer} AND notice_kind = ${event.kind} AND event_id = ${event.eventId}
            AND json_extract(notice, '$.kindVersion') = ${event.kindVersion} AND json_extract(notice, '$.subject.id') = ${event.subjectId}
            LIMIT 2`,
            decodeItems,
          ),
          storageFailure,
        ),
        rows => (rows.length === 1 && rows[0] !== undefined ? toItem(rows[0], now) : undefined),
      ),

    claimAction: (item: InboxItem, eventId: string, now: number) =>
      Effect.map(
        Effect.mapError(
          sql`UPDATE inbox_items SET acted_event_id = ${eventId}
          WHERE id = ${item.id} AND ${ownedBy(item.participant)} AND event_id = ${eventId}
            AND acted_event_id IS NOT ${eventId} AND resolved_at IS NULL AND (expires_at IS NULL OR expires_at > ${now})
          RETURNING id`,
          storageFailure,
        ),
        rows => rows.length === 1,
      ),

    archiveActed: (item: InboxItem, eventId: string, now: number) =>
      atomically(
        Effect.gen(function* () {
          const rows = yield* Effect.flatMap(
            sql`UPDATE inbox_items SET archived_at = ${now}, updated_at = ${now}
          WHERE id = ${item.id} AND ${ownedBy(item.participant)} AND event_id = ${eventId} AND archived_at IS NULL
          RETURNING ${sql.literal(columns)}`,
            decodeItems,
          )

          return rows[0] === undefined ? undefined : yield* changeOf(rows[0], now)
        }),
      ),

    accept: (input: {
      readonly producerScope: string
      readonly event: NotificationEvent
      readonly recipients: ReadonlyArray<ParticipantRef>
      readonly now: number
    }) =>
      atomically(
        Effect.gen(function* () {
          const inserted = yield* appendEvent(input.producerScope, input.event)
          if (inserted.length === 0) return []
          const results = yield* Effect.forEach(input.recipients, participant => project(input.producerScope, { participant, event: input.event }, input.now))

          return results.filter(change => change !== undefined)
        }),
      ),

    resolve: (owner: ParticipantRef, input: ResolveEvent, now: number) =>
      atomically(
        Effect.gen(function* () {
          const key = sourceKey(input)
          const producerScope = JSON.stringify(owner.installation)
          const recipient = input.recipient === undefined ? '' : JSON.stringify([owner.installation, input.recipient])
          const revision = input.sourceRevision ?? null
          const inserted = yield* sql`INSERT INTO inbox_source_closures (producer_scope, producer, kind, source_key, recipient, revision, closed_at)
        VALUES (${producerScope}, ${input.producer}, ${input.kind}, ${key}, ${recipient}, ${revision}, ${input.resolvedAt})
        ON CONFLICT DO UPDATE SET revision = excluded.revision, closed_at = excluded.closed_at
        WHERE (revision IS NULL AND (excluded.revision IS NOT NULL OR excluded.closed_at > closed_at)) OR excluded.revision > revision
        RETURNING source_key`
          if (inserted.length === 0) return []
          const rows = yield* Effect.flatMap(
            sql`UPDATE inbox_items SET resolved_at = ${input.resolvedAt}, resolution = ${input.resolution}, updated_at = ${now}
        WHERE producer_scope = ${producerScope} AND producer = ${input.producer} AND notice_kind = ${input.kind} AND source_key = ${key}
          AND (${recipient} = '' OR json_array(installation, participant_id) = ${recipient})
          AND (${revision} IS NOT NULL AND (source_revision IS NULL OR source_revision <= ${revision})
            OR ${revision} IS NULL AND source_revision IS NULL AND occurred_at <= ${input.resolvedAt})
          AND (resolved_at IS NULL OR resolved_at < ${input.resolvedAt}) RETURNING ${sql.literal(columns)}`,
            decodeItems,
          )
          return yield* Effect.forEach(rows, row => changeOf(row, now))
        }),
      ),

    /** Every row one run produced, across recipients: the run observer reconciles these when its state changes. */
    itemsForRun: (runId: string) =>
      Effect.mapError(
        Effect.flatMap(sql`SELECT ${sql.literal(columns)} FROM inbox_items WHERE run_id = ${runId} ${order}`, rows =>
          Effect.map(decodeItems(rows), decoded => decoded.map(row => toItem(row))),
        ),
        storageFailure,
      ),

    /**
     * Whether `participant` holds an open notice about a `subjectKind` subject in `thread` (an asked `question`): a run
     * there waiting on the tool of that name writes no row of its own. A snoozed notice is still open.
     */
    holdsOpenNotice: (input: { readonly participant: ParticipantRef; readonly thread: string; readonly subjectKind: string; readonly now: number }) =>
      Effect.mapError(
        Effect.map(
          sql`SELECT id FROM inbox_items WHERE ${ownedBy(input.participant)} AND thread = ${input.thread} AND notice IS NOT NULL
            AND json_extract(notice, '$.subject.kind') = ${input.subjectKind}
            AND archived_at IS NULL AND resolved_at IS NULL AND (expires_at IS NULL OR expires_at > ${input.now}) LIMIT 1`,
          rows => rows.length > 0,
        ),
        storageFailure,
      ),

    /**
     * Whether `participant` settled a notice in `thread` (answered or skipped an asked question) at `since` or later: the
     * run that waited on that answer then ends already read for them.
     */
    settledNoticeSince: (input: { readonly participant: ParticipantRef; readonly thread: string; readonly since: number }) =>
      Effect.mapError(
        Effect.map(
          sql`SELECT id FROM inbox_items WHERE ${ownedBy(input.participant)} AND thread = ${input.thread} AND notice IS NOT NULL
            AND resolved_at IS NOT NULL AND resolved_at >= ${input.since} LIMIT 1`,
          rows => rows.length > 0,
        ),
        storageFailure,
      ),

    recordWriter: (input: { readonly thread: string; readonly participant: ParticipantRef }) =>
      Effect.mapError(
        Effect.flatMap(
          encodeParticipant(input.participant),
          participant =>
            sql`INSERT INTO inbox_thread_writers (thread, participant, participant_id, installation)
            VALUES (${input.thread}, ${participant}, ${input.participant.id}, ${input.participant.installation}) ON CONFLICT DO NOTHING`,
        ),
        storageFailure,
      ).pipe(Effect.asVoid),

    writersOf: (thread: string) =>
      Effect.mapError(Effect.flatMap(sql`SELECT participant FROM inbox_thread_writers WHERE thread = ${thread}`, decodeWriters), storageFailure).pipe(
        Effect.map(rows => rows.map(row => row.participant)),
      ),

    /** The run rows in `thread` waiting on `tool` for `participant`: a notice about that tool's subject replaces them. */
    runRowsWaitingOn: (input: { readonly participant: ParticipantRef; readonly thread: string; readonly tool: string }) =>
      Effect.mapError(
        Effect.flatMap(
          sql`SELECT ${sql.literal(columns)} FROM inbox_items WHERE ${ownedBy(input.participant)} AND thread = ${input.thread}
            AND run_id IS NOT NULL AND waiting_on = ${input.tool}`,
          rows => Effect.map(decodeItems(rows), decoded => decoded.map(row => toItem(row))),
        ),
        storageFailure,
      ),

    /** Records a row, or answers undefined when its dedupe key is already recorded: also by another server a moment ago. */
    insert: (input: NewItem) =>
      atomically(
        Effect.gen(function* () {
          const participant = yield* encodeParticipant(input.item.participant)
          const source = yield* encodeSource(input.item.source)
          const anchor = yield* encodeAnchor(input.item.anchor ?? null)
          const from = input.item.from === undefined ? null : yield* encodeParticipant(input.item.from)
          const rows = yield* Effect.flatMap(
            sql`INSERT INTO inbox_items (id, participant, participant_id, installation, thread, run_id, kind, needs_you, title, body, url, source, status, dedupe_key, created_at, updated_at, waiting_on, anchor, from_participant)
            VALUES (${input.item.id}, ${participant}, ${input.item.participant.id}, ${input.item.participant.installation}, ${input.item.thread}, ${input.item.runId}, ${input.item.kind}, ${input.item.needsYou ? 1 : 0},
              ${input.item.title}, ${input.item.body}, ${input.item.url}, ${source}, ${input.item.status}, ${input.dedupeKey}, ${input.item.createdAt}, ${input.item.updatedAt}, ${input.item.waitingOn ?? null}, ${anchor}, ${from}) ON CONFLICT DO NOTHING RETURNING ${sql.literal(columns)}`,
            decodeItems,
          )
          const row = rows[0]

          return row === undefined ? undefined : yield* changeOf(row, input.item.updatedAt)
        }),
      ),

    /** Replaces the mutable fields of one row (state change, mention body refresh). */
    update: (item: AttentionItem) =>
      atomically(
        Effect.gen(function* () {
          const rows = yield* sql`UPDATE inbox_items SET kind = ${item.kind}, needs_you = ${item.needsYou ? 1 : 0}, title = ${item.title},
            body = ${item.body}, url = ${item.url}, status = ${item.status}, updated_at = ${item.updatedAt}, waiting_on = ${item.waitingOn ?? null}
            WHERE id = ${item.id} RETURNING ${sql.literal(columns)}`
          const [row] = yield* decodeItems(rows)

          return row === undefined ? undefined : yield* changeOf(row, item.updatedAt)
        }),
      ),

    remove: (id: string) =>
      atomically(
        Effect.gen(function* () {
          const rows = yield* sql`DELETE FROM inbox_items WHERE id = ${id} RETURNING id`
          const found = yield* decodeIds(rows)

          if (found.length === 0) return undefined
          return { id, cursor: yield* nextCursor }
        }),
      ),

    changeRecipientState: (input: {
      readonly participant: ParticipantRef
      readonly ids: ReadonlyArray<string>
      readonly change: RecipientChange
      readonly now: number
    }) =>
      atomicallyTyped(
        Effect.gen(function* () {
          const ids = [...new Set(input.ids)]
          if (ids.length === 0) return []
          const found = yield* Effect.flatMap(sql`SELECT id FROM inbox_items WHERE ${ownedBy(input.participant)} AND ${sql.in('id', ids)}`, decodeIds)
          const owned = new Set(found.map(row => row.id))
          const missing = ids.filter(id => !owned.has(id))
          if (missing.length > 0) return yield* InboxStoreIdentity.itemNotFound(missing)
          const clause = yield* changeClause(input.change, input.now)
          const rows = yield* Effect.flatMap(
            sql`UPDATE inbox_items SET ${clause.set}, updated_at = ${input.now}
          WHERE ${ownedBy(input.participant)} AND ${sql.in('id', ids)} AND ${clause.guard} RETURNING ${sql.literal(columns)}`,
            decodeItems,
          )
          return yield* Effect.forEach(rows, row => changeOf(row, input.now))
        }),
      ),

    /**
     * Archives what nobody needs to see again: read rows that ask nothing after `readMs`, unread ones after `unreadMs`,
     * and read failures after `failedReadMs` (0 skips that rule). An unread failure, an open approval, a snoozed row and
     * a row waiting on a tool stay; a material new event unarchives a row as before.
     */
    autoArchive: (input: { readonly now: number; readonly readMs: number; readonly unreadMs: number; readonly failedReadMs: number }) =>
      atomically(
        Effect.gen(function* () {
          const never = input.now + 1
          const readBefore = input.readMs > 0 ? input.now - input.readMs : -never
          const unreadBefore = input.unreadMs > 0 ? input.now - input.unreadMs : -never
          const failedReadBefore = input.failedReadMs > 0 ? input.now - input.failedReadMs : -never
          const rows = yield* Effect.flatMap(
            sql`UPDATE inbox_items SET archived_at = ${input.now}, updated_at = ${input.now}
          WHERE archived_at IS NULL AND resolved_at IS NULL AND snooze IS NULL AND waiting_on IS NULL
            AND ((needs_you = 0 AND kind <> 'failed' AND status = 'read' AND updated_at <= ${readBefore})
              OR (needs_you = 0 AND kind <> 'failed' AND status = 'unread' AND created_at <= ${unreadBefore})
              OR (kind = 'failed' AND status = 'read' AND updated_at <= ${failedReadBefore}))
          RETURNING ${sql.literal(columns)}`,
            decodeItems,
          )
          return yield* Effect.forEach(rows, row => changeOf(row, input.now))
        }),
      ),

    /**
     * When the first row `autoArchive` would archive becomes due, or null when no row waits. The pass reads this before
     * every write it would make, so an inbox with nothing due costs one read instead of a transaction and its events.
     * Every change of a row asks again, so the index is named: left to choose, SQLite reads each waiting row whole.
     */
    nextArchiveAt: (input: { readonly readMs: number; readonly unreadMs: number; readonly failedReadMs: number }) =>
      sql`SELECT MIN(CASE
            WHEN needs_you = 0 AND kind <> 'failed' AND status = 'read' AND ${input.readMs} > 0 THEN updated_at + ${input.readMs}
            WHEN needs_you = 0 AND kind <> 'failed' AND status = 'unread' AND ${input.unreadMs} > 0 THEN created_at + ${input.unreadMs}
            WHEN kind = 'failed' AND status = 'read' AND ${input.failedReadMs} > 0 THEN updated_at + ${input.failedReadMs}
          END) AS due
          FROM inbox_items INDEXED BY inbox_items_waiting
          WHERE archived_at IS NULL AND resolved_at IS NULL AND snooze IS NULL AND waiting_on IS NULL`.pipe(
        Effect.flatMap(decodeDue),
        Effect.mapError(storageFailure),
        Effect.map(rows => rows[0]?.due ?? null),
      ),
  }
}
