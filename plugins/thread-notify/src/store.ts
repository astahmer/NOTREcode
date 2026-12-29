import { type ParticipantJson, ParticipantSchema } from '@notrecode/kernel/delegation'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { allThreadEvents, ThreadEvent, ThreadNotifyStorageFailed } from './contracts.ts'
import type { WatchEdge } from './watch-model.ts'

const EdgeRow = Schema.Struct({ subscriber_thread: Schema.String, target_thread: Schema.String })
const decodeEdges = Schema.decodeUnknownEffect(Schema.Array(EdgeRow))
const InsertedRow = Schema.Struct({ subscriber_thread: Schema.String })
const decodeInserted = Schema.decodeUnknownEffect(Schema.Array(InsertedRow))
const WakeRow = Schema.Struct({ subscriber_thread: Schema.String, muted: Schema.Int, events: Schema.String, acts_for: Schema.NullOr(Schema.String) })
const decodeWakes = Schema.decodeUnknownEffect(Schema.Array(WakeRow))
const WatchRow = Schema.Struct({
  subscriber_thread: Schema.String,
  target_thread: Schema.String,
  created_at: Schema.Int,
  source: Schema.String,
  muted: Schema.Int,
  events: Schema.String,
})
const decodeWatches = Schema.decodeUnknownEffect(Schema.Array(WatchRow))
const MuteRow = Schema.Struct({ muted: Schema.Int })
const decodeMutes = Schema.decodeUnknownEffect(Schema.Array(MuteRow))

/** One notice as it was decided, kept until it is posted and its reader woken, so a stop in between loses nothing. */
const Notice = Schema.Struct({
  key: Schema.String,
  target: Schema.String,
  subscriber: Schema.String,
  text: Schema.String,
  kind: Schema.String,
  wake: Schema.Boolean,
  /** Whoever recorded the watch: the turn it wakes acts for them. */
  actsFor: Schema.optionalKey(ParticipantSchema),
  /** A completed turn waits for the reader's next turn instead of waking it at once. Absent on notices recorded before waiting existed. */
  waiting: Schema.optionalKey(Schema.Boolean),
  data: Schema.Record(Schema.String, Schema.Json),
})
export type Notice = typeof Notice.Type
const NoticeJson = Schema.fromJsonString(Notice)
const encodeNotice = Schema.encodeEffect(NoticeJson)
const decodeNotices = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ notice: NoticeJson })))
const WaitingRow = Schema.Struct({ notice: NoticeJson, message_seq: Schema.NullOr(Schema.Int), posted_at: Schema.NullOr(Schema.Int) })
const decodeWaitingRows = Schema.decodeUnknownEffect(Schema.Array(WaitingRow))

/** A waiting notice with the seq of the message it posted, so a turn that read that message clears it, and when it was posted. */
interface WaitingNotice {
  readonly notice: Notice
  readonly messageSeq: number | null
  readonly postedAt: number | null
}

/** One recorded subscription as a reader sees it: the thread at the other end, whether it wakes, and where it came from. */
export interface WatchRecord {
  readonly thread: string
  readonly muted: boolean
  readonly source: string
  readonly since: number
  readonly events: ReadonlyArray<ThreadEvent>
}

/** A watch as the wake path reads it: who hears a turn end, and whether that subscriber is woken for it. */
interface Wake {
  readonly subscriber: string
  readonly muted: boolean
  readonly events: ReadonlyArray<ThreadEvent>
  /** Whoever recorded the watch; absent when nobody readable is recorded. */
  readonly actsFor?: ParticipantJson
}

const ActsFor = Schema.fromJsonString(ParticipantSchema)
const encodeActsFor = Schema.encodeEffect(ActsFor)
const decodeActsFor = Schema.decodeUnknownOption(ActsFor)

const wakeOf = (row: typeof WakeRow.Type): Wake => ({
  subscriber: row.subscriber_thread,
  muted: row.muted !== 0,
  events: eventsOf(row.events),
  ...Option.match(decodeActsFor(row.acts_for), { onNone: () => ({}), onSome: actsFor => ({ actsFor }) }),
})

const isThreadEvent = Schema.is(ThreadEvent)

/** The `events` column: the event names, comma separated; a name this build does not know is skipped. */
const eventsOf = (text: string): ReadonlyArray<ThreadEvent> => text.split(',').filter(isThreadEvent)

const recordOf = (row: typeof WatchRow.Type, watching: boolean): WatchRecord => ({
  thread: watching ? row.target_thread : row.subscriber_thread,
  muted: row.muted !== 0,
  source: row.source,
  since: row.created_at,
  events: eventsOf(row.events),
})

const failure = (what: string) => (cause: unknown) =>
  new ThreadNotifyStorageFailed({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database (`notre doctor`), then retry.' })

export interface WatchStore {
  /** Every recorded edge, for the cycle check and for tests. */
  readonly edges: Effect.Effect<ReadonlyArray<WatchEdge>, ThreadNotifyStorageFailed>
  /** Insert one edge; false when the pair was already recorded. */
  readonly subscribe: (input: {
    readonly subscriber: string
    readonly target: string
    readonly by: ParticipantJson
    readonly source: 'create' | 'prompt' | 'manual'
    readonly at: number
    /** Default every event. */
    readonly events?: ReadonlyArray<ThreadEvent>
  }) => Effect.Effect<boolean, ThreadNotifyStorageFailed>
  /** Replace what one recorded edge reports; false when the pair was not recorded. `by` counts only where nobody is recorded yet. */
  readonly setEvents: (input: {
    readonly subscriber: string
    readonly target: string
    readonly by: ParticipantJson
    readonly events: ReadonlyArray<ThreadEvent>
  }) => Effect.Effect<boolean, ThreadNotifyStorageFailed>
  /** The threads that hear `target`'s turn ends, oldest first, each with whether it is woken for them. */
  readonly wakesOf: (target: string) => Effect.Effect<ReadonlyArray<Wake>, ThreadNotifyStorageFailed>
  /** The subscriptions `subscriber` holds: what it hears, oldest first. */
  readonly watchingOf: (subscriber: string) => Effect.Effect<ReadonlyArray<WatchRecord>, ThreadNotifyStorageFailed>
  /** The subscriptions on `target`: who hears it, oldest first. */
  readonly watchersOf: (target: string) => Effect.Effect<ReadonlyArray<WatchRecord>, ThreadNotifyStorageFailed>
  /** Mute or unmute one recorded edge: `changed` is false when the pair was not recorded or already had that state. */
  readonly mute: (input: {
    readonly subscriber: string
    readonly target: string
    readonly muted: boolean
  }) => Effect.Effect<{ readonly changed: boolean; readonly muted: boolean }, ThreadNotifyStorageFailed>
  /** Remove one edge; false when there was none. */
  readonly unsubscribe: (input: { readonly subscriber: string; readonly target: string }) => Effect.Effect<boolean, ThreadNotifyStorageFailed>
  /**
   * Record the one notice a subscriber gets for one event, and answer what is still to do: the notice as first recorded
   * while it is unfinished (a stopped process left it, or another one is at it), null once it was delivered.
   */
  readonly openNotice: (input: { readonly notice: Notice; readonly at: number }) => Effect.Effect<Notice | null, ThreadNotifyStorageFailed>
  /** Notices recorded and never finished, oldest first. */
  readonly unfinishedNotices: Effect.Effect<ReadonlyArray<Notice>, ThreadNotifyStorageFailed>
  /**
   * The notice was posted and its reader woken, or there is nobody left to tell (`messageId` null); a waiting notice is
   * marked waiting in the same statement, with the seq of the message it posted.
   */
  readonly noticeDone: (input: {
    readonly notice: Notice
    readonly messageId: string | null
    readonly messageSeq?: number | null
    readonly at: number
    readonly waiting?: boolean
  }) => Effect.Effect<void, ThreadNotifyStorageFailed>
  /** The waiting notices of one reader, newest first. */
  readonly waitingNotices: (subscriber: string) => Effect.Effect<ReadonlyArray<WaitingNotice>, ThreadNotifyStorageFailed>
  /** Every reader with at least one waiting notice. */
  readonly readersWaiting: Effect.Effect<ReadonlyArray<string>, ThreadNotifyStorageFailed>
  /** The wake path took these waiting notices' turn: clear their waiting flag. */
  readonly clearWaiting: (input: { readonly subscriber: string; readonly keys: ReadonlyArray<string> }) => Effect.Effect<void, ThreadNotifyStorageFailed>
  /** Clear the waiting notices whose message seq a turn read (up to `through`, leaving out `unread`). */
  readonly clearWaitingRead: (input: {
    readonly subscriber: string
    readonly through: number
    readonly unread: ReadonlyArray<number>
  }) => Effect.Effect<void, ThreadNotifyStorageFailed>
  /** Drop notice claims older than `before`: the table is bookkeeping, not history. */
  readonly pruneNotices: (before: number) => Effect.Effect<void, ThreadNotifyStorageFailed>
  readonly cursor: Effect.Effect<number | undefined, ThreadNotifyStorageFailed>
  readonly saveCursor: (cursor: number) => Effect.Effect<void, ThreadNotifyStorageFailed>
}

/** The subscriptions and notice claims this plugin owns; no other plugin reads these tables. */
export const makeWatchStore = (sql: SqlClient.SqlClient): WatchStore => ({
  edges: Effect.flatMap(sql`SELECT subscriber_thread, target_thread FROM thread_turn_watches`, decodeEdges).pipe(
    Effect.map(rows => rows.map(row => ({ subscriber: row.subscriber_thread, target: row.target_thread }))),
    Effect.mapError(failure('read subscriptions')),
  ),
  wakesOf: (target: string) =>
    Effect.flatMap(
      sql`SELECT subscriber_thread, muted, events, acts_for FROM thread_turn_watches WHERE target_thread = ${target} ORDER BY created_at, subscriber_thread`,
      decodeWakes,
    ).pipe(
      Effect.map(rows => rows.map(wakeOf)),
      Effect.mapError(failure('read subscriptions')),
    ),
  watchingOf: (subscriber: string) =>
    Effect.flatMap(
      sql`SELECT subscriber_thread, target_thread, created_at, source, muted, events FROM thread_turn_watches WHERE subscriber_thread = ${subscriber} ORDER BY created_at, target_thread`,
      decodeWatches,
    ).pipe(
      Effect.map(rows => rows.map(row => recordOf(row, true))),
      Effect.mapError(failure('read subscriptions')),
    ),
  watchersOf: (target: string) =>
    Effect.flatMap(
      sql`SELECT subscriber_thread, target_thread, created_at, source, muted, events FROM thread_turn_watches WHERE target_thread = ${target} ORDER BY created_at, subscriber_thread`,
      decodeWatches,
    ).pipe(
      Effect.map(rows => rows.map(row => recordOf(row, false))),
      Effect.mapError(failure('read subscriptions')),
    ),
  mute: input =>
    Effect.gen(function* () {
      const muted = input.muted ? 1 : 0
      const changed = yield* sql`UPDATE thread_turn_watches SET muted = ${muted}
          WHERE subscriber_thread = ${input.subscriber} AND target_thread = ${input.target} AND muted != ${muted}
          RETURNING muted`.pipe(
        Effect.flatMap(decodeMutes),
        Effect.map(rows => rows.length > 0),
      )
      const recorded = yield* sql`SELECT muted FROM thread_turn_watches WHERE subscriber_thread = ${input.subscriber} AND target_thread = ${input.target}`.pipe(
        Effect.flatMap(decodeMutes),
      )

      return { changed, muted: (recorded[0]?.muted ?? 0) !== 0 }
    }).pipe(Effect.mapError(failure('mute a turn-end subscription'))),
  subscribe: input =>
    Effect.gen(function* () {
      const actsFor = yield* encodeActsFor(input.by)
      const added = yield* Effect.flatMap(
        sql`INSERT INTO thread_turn_watches (subscriber_thread, target_thread, created_at, created_by, source, events, acts_for)
          VALUES (${input.subscriber}, ${input.target}, ${input.at}, ${input.by.id}, ${input.source}, ${(input.events ?? allThreadEvents).join(',')}, ${actsFor})
          ON CONFLICT (subscriber_thread, target_thread) DO NOTHING
          RETURNING subscriber_thread`,
        decodeInserted,
      )
      if (added.length === 0)
        yield* sql`UPDATE thread_turn_watches SET acts_for = ${actsFor}
          WHERE subscriber_thread = ${input.subscriber} AND target_thread = ${input.target} AND acts_for IS NULL`

      return added.length > 0
    }).pipe(Effect.mapError(failure('record a turn-end subscription'))),
  setEvents: input =>
    Effect.flatMap(
      Effect.flatMap(
        encodeActsFor(input.by),
        actsFor => sql`UPDATE thread_turn_watches SET events = ${input.events.join(',')}, acts_for = COALESCE(acts_for, ${actsFor})
          WHERE subscriber_thread = ${input.subscriber} AND target_thread = ${input.target}
          RETURNING subscriber_thread`,
      ),
      decodeInserted,
    ).pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(failure('change a subscription’s events')),
    ),
  unsubscribe: input =>
    Effect.flatMap(
      sql`DELETE FROM thread_turn_watches WHERE subscriber_thread = ${input.subscriber} AND target_thread = ${input.target} RETURNING subscriber_thread`,
      decodeInserted,
    ).pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(failure('remove a turn-end subscription')),
    ),
  openNotice: ({ notice, at }) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO thread_turn_notices (run_id, subscriber_thread, target_thread, claimed_at, notice)
          VALUES (${notice.key}, ${notice.subscriber}, ${notice.target}, ${at}, ${yield* encodeNotice(notice)})
          ON CONFLICT (run_id, subscriber_thread) DO NOTHING`
      const open = yield* sql`SELECT notice FROM thread_turn_notices
          WHERE run_id = ${notice.key} AND subscriber_thread = ${notice.subscriber} AND notice IS NOT NULL AND done_at IS NULL`.pipe(
        Effect.flatMap(decodeNotices),
      )

      return open[0]?.notice ?? null
    }).pipe(Effect.mapError(failure('record a notice'))),
  // Read once per start, over at most the notices `pruneNotices` keeps, so it has no index of its own.
  unfinishedNotices: sql`SELECT notice FROM thread_turn_notices WHERE notice IS NOT NULL AND done_at IS NULL ORDER BY claimed_at`.pipe(
    Effect.flatMap(decodeNotices),
    Effect.map(rows => rows.map(row => row.notice)),
    Effect.mapError(failure('read unfinished notices')),
  ),
  noticeDone: ({ notice, messageId, messageSeq, at, waiting }) =>
    sql`UPDATE thread_turn_notices SET message_id = ${messageId}, message_seq = ${messageSeq ?? null}, done_at = ${at}, waiting = ${waiting === true ? 1 : 0}
        WHERE run_id = ${notice.key} AND subscriber_thread = ${notice.subscriber}`.pipe(Effect.asVoid, Effect.mapError(failure('record the sent notice'))),
  waitingNotices: (subscriber: string) =>
    Effect.flatMap(
      sql`SELECT notice, message_seq, done_at AS posted_at FROM thread_turn_notices WHERE subscriber_thread = ${subscriber} AND waiting = 1 ORDER BY claimed_at DESC, rowid DESC`,
      decodeWaitingRows,
    ).pipe(
      Effect.map(rows => rows.map(row => ({ notice: row.notice, messageSeq: row.message_seq, postedAt: row.posted_at }))),
      Effect.mapError(failure('read waiting notices')),
    ),
  readersWaiting: sql<{
    readonly subscriber_thread: string
  }>`SELECT DISTINCT subscriber_thread FROM thread_turn_notices WHERE waiting = 1 ORDER BY subscriber_thread`.pipe(
    Effect.map(rows => rows.map(row => row.subscriber_thread)),
    Effect.mapError(failure('read readers with waiting notices')),
  ),
  clearWaiting: ({ subscriber, keys }) => {
    if (keys.length === 0) return Effect.void
    return sql`UPDATE thread_turn_notices SET waiting = 0
        WHERE subscriber_thread = ${subscriber} AND waiting = 1 AND ${sql.in('run_id', keys)}`.pipe(
      Effect.asVoid,
      Effect.mapError(failure('clear waiting notices')),
    )
  },
  clearWaitingRead: ({ subscriber, through, unread }) => {
    if (through <= 0) return Effect.void
    const apart = unread.length === 0 ? sql`` : sql`AND NOT (${sql.in('message_seq', unread)})`
    return sql`UPDATE thread_turn_notices SET waiting = 0
        WHERE subscriber_thread = ${subscriber} AND waiting = 1 AND message_seq IS NOT NULL AND message_seq <= ${through} ${apart}`.pipe(
      Effect.asVoid,
      Effect.mapError(failure('clear read waiting notices')),
    )
  },
  // Read first: a DELETE takes the write lock even when it removes nothing, which stalls a boot behind another writer.
  pruneNotices: before =>
    sql`SELECT 1 FROM thread_turn_notices WHERE claimed_at < ${before} LIMIT 1`.pipe(
      Effect.flatMap(stale => (stale.length === 0 ? Effect.void : Effect.asVoid(sql`DELETE FROM thread_turn_notices WHERE claimed_at < ${before}`))),
      Effect.mapError(failure('prune notice claims')),
    ),
  cursor: sql<{ readonly cursor: number }>`SELECT cursor FROM thread_notify_state WHERE id = 1`.pipe(
    Effect.map(rows => rows[0]?.cursor),
    Effect.mapError(failure('read the notice cursor')),
  ),
  saveCursor: cursor =>
    sql`INSERT INTO thread_notify_state (id, cursor) VALUES (1, ${cursor}) ON CONFLICT (id) DO UPDATE SET cursor = excluded.cursor`.pipe(
      Effect.asVoid,
      Effect.mapError(failure('save the notice cursor')),
    ),
})
