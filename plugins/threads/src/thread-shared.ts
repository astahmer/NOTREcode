import { processState } from '@notrecode/kernel/process-state'
import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import type { Thread, ThreadsStorageFailure } from './contracts.ts'
import type { OwnStore, ThreadLink } from './store.ts'

/**
 * A fork refers to the messages it starts with instead of copying them: `thread_shared` says which seqs of a thread are
 * those of another one, by the same seqs. A stored message never changes, so what the source does later (more messages, a
 * compaction, its archive) reaches no fork. A copy of 70,000 messages took 7 s and 63 MB, the database locked for all of it
 * (2026-12-26, verification/bench/thread-reads).
 *
 * A source is always the thread that stores the messages, never a fork that refers to them itself, so a fork of a fork
 * reads as directly as a fork.
 */
export const threadSharedMigration: Migration = {
  id: '031-thread-shared',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(
      Effect.all([
        sql`CREATE TABLE thread_shared (
          thread_id TEXT NOT NULL REFERENCES threads(id),
          source TEXT NOT NULL REFERENCES threads(id),
          after_seq INTEGER NOT NULL,
          upto_seq INTEGER NOT NULL,
          PRIMARY KEY (thread_id, after_seq)
        ) WITHOUT ROWID`,
        sql`CREATE INDEX thread_shared_by_source ON thread_shared (source)`,
        // A server of the version before counts only a thread's own messages and would number the first one of a fork 1.
        sql`CREATE TRIGGER thread_shared_kept BEFORE INSERT ON messages
          WHEN EXISTS (SELECT 1 FROM thread_shared WHERE thread_id = NEW.thread_id AND NEW.seq > after_seq AND NEW.seq <= upto_seq) BEGIN
          SELECT RAISE(ABORT, 'this seq is a message the thread shares with the one it was forked from');
        END`,
      ]),
    ),
  ),
}

/** A thread whose purge began: some of its messages may be gone, so it is neither unarchived nor forked any more. */
export const threadPurgingMigration: Migration = {
  id: '032-thread-purging',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(sql`CREATE TABLE thread_purging (thread_id TEXT PRIMARY KEY REFERENCES threads(id)) WITHOUT ROWID`),
  ),
}

/**
 * What a thread hung under, kept when that thread or the one above it is deleted: ids and the project, no words of either.
 * The page draws no line to a deleted thread, but a rule of the threads above one still finds its way up.
 */
export const threadParentsKeptMigration: Migration = {
  id: '034-thread-parents-kept',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(sql`CREATE TABLE thread_parents_kept (thread_id TEXT PRIMARY KEY, parent_thread TEXT, kind TEXT, project TEXT) WITHOUT ROWID`),
  ),
}

/** The seqs past `after`, up to and with `upto`. */
export interface SeqRange {
  readonly after: number
  readonly upto: number
}

/** Messages in a row that one thread stores. */
export interface Stretch extends SeqRange {
  readonly thread: string
}

const SharedRow = Schema.Struct({ source: Schema.String, after_seq: Schema.Number, upto_seq: Schema.Number })
const decodeShared = Schema.decodeUnknownEffect(Schema.Array(SharedRow))
const decodeReferring = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread_id: Schema.String, after_seq: Schema.Number, upto_seq: Schema.Number })))
const decodeSeqs = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ seq: Schema.Number })))
const decodeThreadIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread_id: Schema.String })))
const decodePlaces = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ seq: Schema.NullOr(Schema.Number), places: Schema.Number })))
const decodeStored = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String, thread_id: Schema.String, seq: Schema.Number })))
const decodeExtent = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ first_seq: Schema.NullOr(Schema.Number), last_seq: Schema.NullOr(Schema.Number) })),
)

/** The id a fork gives a message it refers to: its own, and the same at every read. */
const sharedId = (thread: string, seq: number): string => `${thread}:${seq}`

const seqOfSharedId = (thread: string, id: string): number | undefined => {
  if (!id.startsWith(`${thread}:`)) return undefined
  const seq = Number(id.slice(thread.length + 1))
  return Number.isSafeInteger(seq) ? seq : undefined
}

/** Where the messages of a thread are stored, oldest first; undefined for a thread that stores all of its own. */
const stretchesOf = (sql: SqlClient.SqlClient, thread: string) =>
  Effect.map(
    Effect.flatMap(sql`SELECT source, after_seq, upto_seq FROM thread_shared WHERE thread_id = ${thread} ORDER BY after_seq`, decodeShared),
    (rows): ReadonlyArray<Stretch> | undefined => {
      if (rows.length === 0) return undefined
      const stretches: Array<Stretch> = []
      let at = 0
      for (const row of rows) {
        const last = stretches.at(-1)
        if (row.after_seq > at) stretches.push({ thread, after: at, upto: row.after_seq })
        if (last !== undefined && last.thread === row.source && row.after_seq === at) stretches[stretches.length - 1] = { ...last, upto: row.upto_seq }
        else stretches.push({ thread: row.source, after: row.after_seq, upto: row.upto_seq })
        at = row.upto_seq
      }

      return [...stretches, { thread, after: at, upto: Number.MAX_SAFE_INTEGER }]
    },
  )

/** What of `stretches` lies in `range`, in the order asked for. */
const within = (stretches: ReadonlyArray<Stretch>, range: SeqRange, order: 'asc' | 'desc'): ReadonlyArray<Stretch> => {
  const kept = stretches
    .map(each => ({ thread: each.thread, after: Math.max(each.after, range.after), upto: Math.min(each.upto, range.upto) }))
    .filter(each => each.after < each.upto)
  return order === 'asc' ? kept : kept.toReversed()
}

/** The rows of each stretch in turn, until `limit` are found; those another thread stores are named as messages of `thread`. */
const acrossStretches = Effect.fnUntraced(function* <A extends { readonly id: string; readonly seq: number }, E, R>(
  thread: string,
  stretches: ReadonlyArray<Stretch>,
  limit: number,
  read: (stretch: Stretch, left: number) => Effect.Effect<ReadonlyArray<A>, E, R>,
) {
  const found: Array<A> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the next stretch is read only when this one leaves room
  for (const stretch of stretches) {
    if (found.length >= limit) break
    const rows = yield* read(stretch, limit - found.length)
    for (const row of rows) found.push(stretch.thread === thread ? row : { ...row, id: sharedId(thread, row.seq), ...('thread' in row ? { thread } : {}) })
  }

  return found
})

/** How many messages one step of a purge moves or deletes: about 10 ms of work. */
const purgeStep = 1_000

/** How often messages changed hands in a database, for the reads that take more than one statement. */
const moves = processState({ key: '@notrecode/threads/thread-shared#moves', make: () => new WeakMap<SqlClient.SqlClient, number>() })
const countMove = (sql: SqlClient.SqlClient) => moves.set(sql, (moves.get(sql) ?? 0) + 1)

/** `read` looks up where messages are stored and then reads them there; it runs again when a purge moved some meanwhile. */
const settled = <A, E, R>(sql: SqlClient.SqlClient, read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const before = moves.get(sql)
    return Effect.flatMap(read, found => (moves.get(sql) === before ? Effect.succeed(found) : settled(sql, read)))
  })

export const ThreadShared = { settled, stretchesOf, within, acrossStretches }

const everySeq: SeqRange = { after: 0, upto: Number.MAX_SAFE_INTEGER }

/** `store`, whose reads take a thread's own messages, with the messages each fork refers to in their places. */
export const sharing = (options: {
  readonly sql: SqlClient.SqlClient
  readonly store: OwnStore
  readonly storageFailure: (cause: { readonly message: string }) => ThreadsStorageFailure
}) => {
  const { sql, store, storageFailure } = options
  const placesOf = (thread: string) => Effect.mapError(stretchesOf(sql, thread), storageFailure)

  /** `whole` for a thread that stores all of its own messages, `parts` for a fork. */
  const either = <A, E, R, B, E2, R2>(
    thread: string,
    read: { readonly whole: Effect.Effect<A, E, R>; readonly parts: (stretches: ReadonlyArray<Stretch>) => Effect.Effect<B, E2, R2> },
  ) =>
    settled(
      sql,
      Effect.flatMap(placesOf(thread), (stretches): Effect.Effect<A | B, E | E2, R | R2> => (stretches === undefined ? read.whole : read.parts(stretches))),
    )

  /** The seq `places` messages back from `from`, itself the first of them, or the thread's first when it has fewer. */
  const placeBack = (stretches: ReadonlyArray<Stretch>, from: number, places: number) =>
    Effect.gen(function* () {
      let left = places
      let first: number | undefined
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the older stretch is read only when this one is too short
      for (const stretch of within(stretches, { after: 0, upto: from }, 'desc')) {
        const [found] = yield* Effect.flatMap(
          sql`SELECT MIN(seq) AS seq, COUNT(*) AS places FROM (
            SELECT seq FROM messages WHERE thread_id = ${stretch.thread} AND seq > ${stretch.after} AND seq <= ${stretch.upto} ORDER BY seq DESC LIMIT ${left})`,
          decodePlaces,
        )
        first = found?.seq ?? first
        left -= found?.places ?? 0
        if (left <= 0) break
      }

      return first
    }).pipe(Effect.mapError(storageFailure))

  const listMessages: OwnStore['listMessages'] = asked =>
    Effect.suspend(() => {
      const { endsEarly } = asked
      if (endsEarly === undefined) return listed(asked)
      let ended: number | undefined
      const listing = listed({
        ...asked,
        endsEarly: next => {
          ended = next
        },
      })

      // Told once, by the read that counts.
      return Effect.tap(listing, () => Effect.sync(() => (ended === undefined ? undefined : endsEarly(ended))))
    })

  const listed: OwnStore['listMessages'] = input =>
    either(input.thread, {
      whole: store.listMessages(input),
      parts: stretches =>
        Effect.gen(function* () {
          const oldest = input.within === undefined ? undefined : yield* placeBack(stretches, Number.MAX_SAFE_INTEGER, input.within)
          const range = {
            after: Math.max(input.order === 'asc' ? (input.cursor ?? 0) : 0, (oldest ?? 1) - 1),
            upto: input.order === 'desc' && input.cursor !== undefined ? input.cursor - 1 : Number.MAX_SAFE_INTEGER,
          }
          let endedAt: number | undefined
          let walked: number | undefined
          const page = yield* acrossStretches(input.thread, within(stretches, range, input.order), input.limit, ({ thread, after, upto }, left) =>
            endedAt !== undefined
              ? Effect.succeed([])
              : store.listMessages({
                  ...input,
                  thread,
                  limit: left,
                  within: undefined,
                  among: { after, upto },
                  walked: places => {
                    walked = (walked ?? 0) + places
                  },
                  endsEarly:
                    input.endsEarly === undefined
                      ? undefined
                      : next => {
                          endedAt = next
                        },
                }),
          )
          if (walked !== undefined) yield* Effect.annotateCurrentSpan({ messagesWalked: walked })
          if (endedAt !== undefined) input.endsEarly?.(endedAt)

          return page
        }),
    })

  const latestMessages: OwnStore['latestMessages'] = input =>
    either(input.thread, {
      whole: store.latestMessages(input),
      parts: stretches =>
        acrossStretches(input.thread, within(stretches, { ...everySeq, after: input.after }, 'desc'), input.limit, ({ thread, after, upto }, left) =>
          store.latestMessages({ thread, after, upto, limit: left }),
        ),
    })

  const seqAhead: OwnStore['seqAhead'] = input =>
    either(input.thread, {
      whole: store.seqAhead(input),
      parts: stretches =>
        Effect.gen(function* () {
          const own = yield* store.seqAhead({ ...input, before: 0 })
          const shared = seqOfSharedId(input.thread, input.message)
          const isShared = shared !== undefined && stretches.some(each => each.thread !== input.thread && shared > each.after && shared <= each.upto)
          const seq = own ?? (isShared ? shared : undefined)

          return seq === undefined ? undefined : yield* placeBack(stretches, seq, input.before + 1)
        }),
    })

  const messageSizes: OwnStore['messageSizes'] = input =>
    either(input.thread, {
      whole: store.messageSizes(input),
      parts: stretches =>
        Effect.map(
          acrossStretches(
            input.thread,
            within(stretches, { after: 0, upto: input.before === undefined ? Number.MAX_SAFE_INTEGER : input.before - 1 }, 'desc'),
            input.limit,
            ({ thread, after, upto }, left) =>
              Effect.map(store.messageSizes({ thread, before: undefined, limit: left, among: { after, upto } }), rows => rows.map(row => ({ ...row, id: '' }))),
          ),
          rows => rows.map(({ seq, bytes }) => ({ seq, bytes })),
        ),
    })

  /** Of these seqs, those each stretch holds. */
  const seqsIn = (stretch: Stretch, seqs: ReadonlyArray<number>) => seqs.filter(seq => seq > stretch.after && seq <= stretch.upto)

  const storedParts: OwnStore['storedParts'] = input =>
    either(input.thread, {
      whole: store.storedParts(input),
      parts: stretches =>
        acrossStretches(input.thread, within(stretches, everySeq, 'desc'), input.seqs.length, stretch => {
          const seqs = seqsIn(stretch, input.seqs)
          return seqs.length === 0 ? Effect.succeed([]) : store.storedParts({ thread: stretch.thread, seqs })
        }),
    })

  const searchMessages: OwnStore['searchMessages'] = input =>
    either(input.thread, {
      whole: store.searchMessages(input),
      parts: stretches =>
        Effect.gen(function* () {
          const found = yield* store.searchMessages({ ...input, among: stretches })
          if (found.ids.length === 0) return found
          const rows = yield* sql`SELECT id, thread_id, seq FROM messages WHERE ${sql.in('id', found.ids)}`.pipe(
            Effect.flatMap(decodeStored),
            Effect.mapError(storageFailure),
          )
          const seen = new Map(rows.map(row => [row.id, row.thread_id === input.thread ? row.id : sharedId(input.thread, row.seq)]))

          return { ...found, ids: found.ids.flatMap(id => seen.get(id) ?? []) }
        }),
    })

  const searchEntries: OwnStore['searchEntries'] = input =>
    either(input.thread, {
      whole: store.searchEntries(input),
      // Entries are numbered over all threads, so a page is the newest of what each stretch answers.
      parts: stretches =>
        Effect.map(
          Effect.forEach(stretches, stretch =>
            Effect.map(store.searchEntriesAmong({ ...stretch, before: input.before, limit: input.limit }), rows =>
              rows.map(({ seq, ...row }) => (stretch.thread === input.thread ? row : { ...row, id: sharedId(input.thread, seq) })),
            ),
          ),
          pages =>
            pages
              .flat()
              .toSorted((left, right) => right.entry - left.entry)
              .slice(0, input.limit),
        ),
    })

  const foundMessages: OwnStore['foundMessages'] = input =>
    either(input.thread, {
      whole: store.foundMessages(input),
      parts: stretches =>
        Effect.gen(function* () {
          const own = yield* store.foundMessages(input)
          const seqs = input.ids.flatMap(id => seqOfSharedId(input.thread, id) ?? [])
          const shared = yield* acrossStretches(
            input.thread,
            stretches.filter(each => each.thread !== input.thread),
            Number.MAX_SAFE_INTEGER,
            stretch => store.foundMessagesAt({ thread: stretch.thread, seqs: seqsIn(stretch, seqs) }),
          )

          return [...own, ...shared]
        }),
    })

  /** The count and the newest seq of a fork: what it refers to is known, what it stores is read stretch by stretch. */
  const countsOf = (thread: string, stretches: ReadonlyArray<Stretch>) =>
    Effect.gen(function* () {
      let messages = 0
      let lastSeq = 0
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- two index look-ups for each of a few stretches
      for (const { thread: storedBy, after, upto } of stretches) {
        if (storedBy !== thread) {
          messages += upto - after
          lastSeq = upto
          continue
        }
        const [own] = yield* Effect.flatMap(
          sql`SELECT (SELECT MIN(seq) FROM messages WHERE thread_id = ${thread} AND seq > ${after} AND seq <= ${upto}) AS first_seq,
            (SELECT MAX(seq) FROM messages WHERE thread_id = ${thread} AND seq > ${after} AND seq <= ${upto}) AS last_seq`,
          decodeExtent,
        )
        if (own === undefined || own.first_seq === null || own.last_seq === null) continue
        messages += own.last_seq - own.first_seq + 1
        lastSeq = own.last_seq
      }

      return { messages, lastSeq }
    })

  const messageCounts: OwnStore['messageCounts'] = threads =>
    Effect.gen(function* () {
      const counts = yield* store.messageCounts(threads)
      if (threads.length === 0) return counts
      const forks = yield* Effect.flatMap(sql`SELECT DISTINCT thread_id FROM thread_shared WHERE ${sql.in('thread_id', threads)}`, decodeThreadIds)
      const shared = yield* Effect.forEach(forks, ({ thread_id: thread }) =>
        Effect.flatMap(stretchesOf(sql, thread), stretches => Effect.map(countsOf(thread, stretches ?? []), count => [thread, count] as const)),
      )

      return new Map([...counts, ...shared])
    }).pipe(
      read => settled(sql, read),
      Effect.mapError(cause => (cause._tag === 'ThreadsStorageFailure' ? cause : storageFailure(cause))),
    )

  /**
   * Creates a fork that refers to every message of `source` up to `upto`. The caller has read them all as the one who asked
   * and found nothing left out or changed: what the fork shows is the store's own content.
   */
  const createFork = (input: { readonly thread: Thread; readonly source: string; readonly upto: number; readonly link?: ThreadLink | undefined }) =>
    Effect.gen(function* () {
      const from = (yield* stretchesOf(sql, input.source)) ?? [{ ...everySeq, thread: input.source }]
      const created = yield* store.createThreadWithMessages({ thread: input.thread, messages: [], link: input.link })
      yield* Effect.forEach(
        within(from, { after: 0, upto: input.upto }, 'asc'),
        each => sql`INSERT INTO thread_shared (thread_id, source, after_seq, upto_seq) VALUES (${created.id}, ${each.thread}, ${each.after}, ${each.upto})`,
        { discard: true },
      )
      yield* sql`UPDATE threads SET newest_seq = ${input.upto} WHERE id = ${created.id}`

      return created
    }).pipe(
      sql.withTransaction,
      Effect.mapError(cause => (cause._tag === 'ThreadsStorageFailure' ? cause : storageFailure(cause))),
    )

  /**
   * Before a thread is deleted, the fork that shows the most of its messages takes them, search entries included, and the
   * other forks refer to that one from then on: here the oldest `purgeStep` of them. The ids every fork shows stay the same.
   */
  const handOverOldest = (thread: string, to: string) =>
    Effect.gen(function* () {
      const [taken] = yield* Effect.flatMap(
        sql`SELECT source, after_seq, upto_seq FROM thread_shared WHERE thread_id = ${to} AND source = ${thread} ORDER BY after_seq LIMIT 1`,
        decodeShared,
      )
      if (taken === undefined) return
      const { after_seq: after } = taken
      const upto = Math.min(after + purgeStep, taken.upto_seq)
      countMove(sql)
      // First: a message is not stored among the seqs its thread refers to elsewhere.
      yield* sql`DELETE FROM thread_shared WHERE thread_id = ${to} AND after_seq = ${after}`
      if (upto < taken.upto_seq)
        yield* sql`INSERT INTO thread_shared (thread_id, source, after_seq, upto_seq) VALUES (${to}, ${thread}, ${upto}, ${taken.upto_seq})`
      const others = yield* Effect.flatMap(
        sql`SELECT thread_id, after_seq, upto_seq FROM thread_shared WHERE source = ${thread} AND thread_id <> ${to} AND after_seq < ${upto}`,
        decodeReferring,
      )
      yield* Effect.forEach(
        others,
        other =>
          Effect.gen(function* () {
            const moved = Math.min(other.upto_seq, upto)
            yield* sql`DELETE FROM thread_shared WHERE thread_id = ${other.thread_id} AND after_seq = ${other.after_seq}`
            if (other.upto_seq > upto)
              yield* sql`INSERT INTO thread_shared (thread_id, source, after_seq, upto_seq) VALUES (${other.thread_id}, ${thread}, ${upto}, ${other.upto_seq})`
            // The step before left a row that ends here: it grows, so a long hand-over leaves one row and not one per step.
            const grown = yield* sql`UPDATE thread_shared SET upto_seq = ${moved}
              WHERE thread_id = ${other.thread_id} AND source = ${to} AND upto_seq = ${other.after_seq} RETURNING thread_id`
            if (grown.length === 0)
              yield* sql`INSERT INTO thread_shared (thread_id, source, after_seq, upto_seq) VALUES (${other.thread_id}, ${to}, ${other.after_seq}, ${moved})`
          }),
        { discard: true },
      )
      const rows = sql`thread_id = ${thread} AND seq > ${after} AND seq <= ${upto}`
      yield* sql`UPDATE thread_search_entries SET thread_id = ${to}, id = ${`${to}:`} || (SELECT m.seq FROM messages m WHERE m.id = thread_search_entries.id)
        WHERE id IN (SELECT id FROM messages WHERE ${rows})`
      yield* sql`UPDATE message_marks SET thread_id = ${to} WHERE ${rows}`
      yield* sql`UPDATE messages SET thread_id = ${to}, id = ${`${to}:`} || seq WHERE ${rows}`
    })

  /** Deletes the oldest `purgeStep` messages of a thread with their search entries; false when it holds fewer. */
  const deleteOldest = (thread: string) =>
    Effect.gen(function* () {
      const [last] = yield* Effect.flatMap(sql`SELECT seq FROM messages WHERE thread_id = ${thread} ORDER BY seq LIMIT 1 OFFSET ${purgeStep - 1}`, decodeSeqs)
      if (last === undefined) return false
      const rows = sql`thread_id = ${thread} AND seq <= ${last.seq}`
      yield* sql`DELETE FROM thread_search_entries WHERE id IN (SELECT id FROM messages WHERE ${rows})`
      yield* sql`DELETE FROM messages WHERE ${rows}`

      return true
    })

  /** From here on an archived thread cannot come back or be forked; false for one that is not archived. */
  const beginPurge = (thread: string) =>
    Effect.gen(function* () {
      yield* sql`INSERT OR IGNORE INTO thread_purging (thread_id) SELECT id FROM threads WHERE id = ${thread} AND archived_at IS NOT NULL`
      const begun = yield* sql`SELECT thread_id FROM thread_purging WHERE thread_id = ${thread}`

      return begun.length > 0
    }).pipe(sql.withTransaction, Effect.mapError(storageFailure))

  /** The ids a thread shows its messages by, for the seqs of `range`. One it refers to elsewhere is named without being read. */
  const idsIn = (thread: string, range: SeqRange) =>
    Effect.gen(function* () {
      const stretches = (yield* stretchesOf(sql, thread)) ?? [{ ...everySeq, thread }]
      const ids = yield* Effect.forEach(within(stretches, range, 'asc'), each =>
        each.thread === thread
          ? Effect.flatMap(
              sql`SELECT id, thread_id, seq FROM messages WHERE thread_id = ${thread} AND seq > ${each.after} AND seq <= ${each.upto}`,
              decodeStored,
            )
          : Effect.succeed<ReadonlyArray<{ readonly id: string; readonly seq: number }>>(
              Array.from({ length: each.upto - each.after }, (_, index) => ({ id: sharedId(thread, each.after + index + 1), seq: each.after + index + 1 })),
            ),
      )

      return new Map(ids.flat().map(row => [row.seq, row.id] as const))
    })

  /** The id each message of `source` in `range` has there and in `fork`. */
  const copiesFor = (input: { readonly source: string; readonly fork: string; readonly range: SeqRange }) =>
    settled(
      sql,
      Effect.gen(function* () {
        const there = yield* idsIn(input.fork, input.range)

        return [...(yield* idsIn(input.source, input.range))].flatMap(([seq, from]) => {
          const to = there.get(seq)
          return to === undefined ? [] : [{ from, to }]
        })
      }),
    ).pipe(Effect.mapError(storageFailure))

  /** One short transaction of a purge; undefined while more is left. From the first one on the thread cannot come back. */
  const purgeSome = (thread: string, at: number) =>
    Effect.gen(function* () {
      const archived = yield* sql`SELECT id FROM threads WHERE id = ${thread} AND archived_at IS NOT NULL`
      if (archived.length === 0) return yield* store.purge(thread, at)
      yield* sql`INSERT OR IGNORE INTO thread_purging (thread_id) VALUES (${thread})`
      const [heir] = yield* Effect.flatMap(
        sql`SELECT h.thread_id AS thread_id FROM thread_shared h JOIN threads t ON t.id = h.thread_id
          WHERE h.source = ${thread} GROUP BY h.thread_id ORDER BY MAX(h.upto_seq) DESC, t.created_at, t.rowid LIMIT 1`,
        decodeThreadIds,
      )
      if (heir !== undefined) return yield* Effect.as(handOverOldest(thread, heir.thread_id), undefined)
      yield* sql`DELETE FROM thread_shared WHERE thread_id = ${thread}`
      if (yield* deleteOldest(thread)) return undefined
      yield* sql`DELETE FROM thread_purging WHERE thread_id = ${thread}`

      return yield* store.purge(thread, at)
    }).pipe(
      sql.withTransaction,
      Effect.mapError((cause: SqlError | Schema.SchemaError | ThreadsStorageFailure) =>
        cause._tag === 'ThreadsStorageFailure' ? cause : storageFailure(cause),
      ),
    )

  /**
   * Deletes an archived thread for good in steps of `purgeStep` messages, each a transaction of its own, so the server
   * answers between two of them: 70,000 messages in one stood still for 0.7 s (verification/bench/thread-reads/purge.ts).
   * `inOrder` holds the write order for one step. A purge that stopped half way goes on where it was (`unfinishedPurges`).
   */
  const purge = (
    thread: string,
    at: number,
    inOrder: <A, E, R>(step: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = step => step,
  ): ReturnType<OwnStore['purge']> =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one short transaction at a time is the point
      while (true) {
        const outcome = yield* inOrder(purgeSome(thread, at))
        if (outcome !== undefined) return outcome
        yield* Effect.yieldNow
      }
    }).pipe(Effect.uninterruptible)

  /** The threads whose purge began and did not end: the process stopped between two steps. */
  // whole-table-read: it holds only the threads whose deletion is under way, and is read once per server start.
  const unfinishedPurges = sql`SELECT thread_id FROM thread_purging ORDER BY thread_id`.pipe(
    Effect.flatMap(decodeThreadIds),
    Effect.map(rows => rows.map(row => row.thread_id)),
    Effect.mapError(storageFailure),
  )

  return {
    ...store,
    listMessages,
    latestMessages,
    seqAhead,
    messageSizes,
    storedParts,
    searchMessages,
    searchEntries,
    foundMessages,
    messageCounts,
    createFork,
    beginPurge,
    copiesFor,
    purge,
    unfinishedPurges,
  }
}
