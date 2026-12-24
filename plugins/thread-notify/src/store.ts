import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { allThreadEvents, ThreadEvent, ThreadNotifyStorageFailed } from './contracts.ts'
import type { WatchEdge } from './watch-model.ts'

const EdgeRow = Schema.Struct({ subscriber_thread: Schema.String, target_thread: Schema.String })
const decodeEdges = Schema.decodeUnknownEffect(Schema.Array(EdgeRow))
const InsertedRow = Schema.Struct({ subscriber_thread: Schema.String })
const decodeInserted = Schema.decodeUnknownEffect(Schema.Array(InsertedRow))
const WakeRow = Schema.Struct({ subscriber_thread: Schema.String, muted: Schema.Int, events: Schema.String })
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
}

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
    readonly by: string
    readonly source: 'create' | 'prompt' | 'manual'
    readonly at: number
    /** Default every event. */
    readonly events?: ReadonlyArray<ThreadEvent>
  }) => Effect.Effect<boolean, ThreadNotifyStorageFailed>
  /** Replace what one recorded edge reports; false when the pair was not recorded. */
  readonly setEvents: (input: {
    readonly subscriber: string
    readonly target: string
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
  /** Claim the one notification one subscriber gets for one turn: false when another process already claimed it. */
  readonly claimNotice: (input: {
    readonly runId: string
    readonly subscriber: string
    readonly target: string
    readonly at: number
  }) => Effect.Effect<boolean, ThreadNotifyStorageFailed>
  readonly noticeSent: (input: {
    readonly runId: string
    readonly subscriber: string
    readonly messageId: string
  }) => Effect.Effect<void, ThreadNotifyStorageFailed>
  /** Drop notification claims older than `before`: the table is bookkeeping, not history. */
  readonly pruneNotices: (before: number) => Effect.Effect<void, ThreadNotifyStorageFailed>
  readonly cursor: Effect.Effect<number | undefined, ThreadNotifyStorageFailed>
  readonly saveCursor: (cursor: number) => Effect.Effect<void, ThreadNotifyStorageFailed>
}

/** The subscriptions and notification claims this plugin owns; no other plugin reads these tables. */
export const makeWatchStore = (sql: SqlClient.SqlClient): WatchStore => ({
  edges: Effect.flatMap(sql`SELECT subscriber_thread, target_thread FROM thread_turn_watches`, decodeEdges).pipe(
    Effect.map(rows => rows.map(row => ({ subscriber: row.subscriber_thread, target: row.target_thread }))),
    Effect.mapError(failure('read subscriptions')),
  ),
  wakesOf: (target: string) =>
    Effect.flatMap(
      sql`SELECT subscriber_thread, muted, events FROM thread_turn_watches WHERE target_thread = ${target} ORDER BY created_at, subscriber_thread`,
      decodeWakes,
    ).pipe(
      Effect.map(rows => rows.map(row => ({ subscriber: row.subscriber_thread, muted: row.muted !== 0, events: eventsOf(row.events) }))),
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
    Effect.flatMap(
      sql`INSERT INTO thread_turn_watches (subscriber_thread, target_thread, created_at, created_by, source, events)
          VALUES (${input.subscriber}, ${input.target}, ${input.at}, ${input.by}, ${input.source}, ${(input.events ?? allThreadEvents).join(',')})
          ON CONFLICT (subscriber_thread, target_thread) DO NOTHING
          RETURNING subscriber_thread`,
      decodeInserted,
    ).pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(failure('record a turn-end subscription')),
    ),
  setEvents: input =>
    Effect.flatMap(
      sql`UPDATE thread_turn_watches SET events = ${input.events.join(',')}
          WHERE subscriber_thread = ${input.subscriber} AND target_thread = ${input.target}
          RETURNING subscriber_thread`,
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
  claimNotice: input =>
    Effect.flatMap(
      sql`INSERT INTO thread_turn_notices (run_id, subscriber_thread, target_thread, claimed_at)
          VALUES (${input.runId}, ${input.subscriber}, ${input.target}, ${input.at})
          ON CONFLICT (run_id, subscriber_thread) DO NOTHING
          RETURNING subscriber_thread`,
      decodeInserted,
    ).pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(failure('claim a turn-end notification')),
    ),
  noticeSent: input =>
    sql`UPDATE thread_turn_notices SET message_id = ${input.messageId} WHERE run_id = ${input.runId} AND subscriber_thread = ${input.subscriber}`.pipe(
      Effect.asVoid,
      Effect.mapError(failure('record the sent notification')),
    ),
  // Read first: a DELETE takes the write lock even when it removes nothing, which stalls a boot behind another writer.
  pruneNotices: before =>
    sql`SELECT 1 FROM thread_turn_notices WHERE claimed_at < ${before} LIMIT 1`.pipe(
      Effect.flatMap(stale => (stale.length === 0 ? Effect.void : Effect.asVoid(sql`DELETE FROM thread_turn_notices WHERE claimed_at < ${before}`))),
      Effect.mapError(failure('prune notification claims')),
    ),
  cursor: sql<{ readonly cursor: number }>`SELECT cursor FROM thread_notify_state WHERE id = 1`.pipe(
    Effect.map(rows => rows[0]?.cursor),
    Effect.mapError(failure('read the notification cursor')),
  ),
  saveCursor: cursor =>
    sql`INSERT INTO thread_notify_state (id, cursor) VALUES (1, ${cursor}) ON CONFLICT (id) DO UPDATE SET cursor = excluded.cursor`.pipe(
      Effect.asVoid,
      Effect.mapError(failure('save the notification cursor')),
    ),
})
