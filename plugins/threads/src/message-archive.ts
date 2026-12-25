import { readColdSegment, writeColdSegment } from '@notrecode/storage/cold-segments'
import { transaction } from '@notrecode/storage'
import { Clock, Effect, FileSystem, Option, Path, Schema, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import { ThreadsStorageFailure } from './contracts.ts'
import type { ThreadsStore } from './store.ts'

/** One message row exactly as stored, so a restore writes it back with its id, seq and rowid-free columns intact. */
const ColdMessage = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.String,
  seq: Schema.Number,
  parts: Schema.String,
  author: Schema.String,
  on_behalf_of: Schema.NullOr(Schema.String),
  chain: Schema.NullOr(Schema.String),
  correlation_id: Schema.String,
  at: Schema.Number,
})

/** Messages one statement reads: a thread can hold thousands, and nothing else is answered while they are read. */
const messagePage = 50

/** Bytes as SQLite counts `LENGTH(CAST(parts AS BLOB))`, so a dry run and the move report the same total. */
const utf8 = new TextEncoder()

const encodeLine = Schema.encodeEffect(Schema.fromJsonString(ColdMessage))

const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(ColdMessage))

const decodeMessages = Schema.decodeUnknownEffect(Schema.Array(ColdMessage))

const decodeDatabaseFiles = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ file: Schema.String })))

const decodeThreadIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))

const ColdRecord = Schema.Struct({ file: Schema.String, rows: Schema.Number, sha256: Schema.String })

const decodeColdRecords = Schema.decodeUnknownEffect(Schema.Array(ColdRecord))

const decodeColdCounts = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread_id: Schema.String, rows: Schema.Number })))

const decodeArchived = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ archived: Schema.Number })))

const MovedTotals = Schema.Struct({ messages: Schema.Number, bytes: Schema.NullOr(Schema.Number) })

const decodeMovedTotals = Schema.decodeUnknownEffect(Schema.NonEmptyArray(MovedTotals))

/** One thread's older messages moved to a segment. */
interface FrozenMessages {
  readonly messages: number
  readonly bytes: number
  readonly segmentBytes: number
}

export interface MessageArchive {
  /** Threads archived at or before `before` whose older messages are still in the database, oldest archive first. */
  readonly freezable: (options: { readonly before: number; readonly limit: number }) => Effect.Effect<ReadonlyArray<string>, ThreadsStorageFailure>
  /** What freezing `threads` would move: every message but each thread's newest. */
  readonly measure: (threads: ReadonlyArray<string>) => Effect.Effect<{ readonly messages: number; readonly bytes: number }, ThreadsStorageFailure>
  /**
   * Writes and verifies one segment of an archived thread's messages but its newest, records it, then deletes them. The
   * newest stays, so the list's facts (empty, newest seq) read without a restore; the search entries all stay.
   */
  readonly freeze: (thread: string) => Effect.Effect<FrozenMessages | null, ThreadsStorageFailure>
  /** Writes a thread's moved messages back and forgets its segment; nothing when none moved. */
  readonly thaw: (thread: string) => Effect.Effect<void, ThreadsStorageFailure>
  /** A page read with the thread's messages back in place, also when they are moved away between two steps of the read. */
  readonly page: (input: PageAsked, read: PageRead) => PageRead
  /** `store` with a thread's messages restored before a page reads them or it is unarchived, and counted while they are away. */
  readonly thawing: (store: ThreadsStore) => ThreadsStore
}

type PageAsked = { readonly thread: string; readonly limit: number }
type PageRead = ReturnType<ThreadsStore['listMessages']>

const failed = (operation: string) => (cause: { readonly message: string }) =>
  new ThreadsStorageFailure({
    message: `threads ${operation} failed: ${cause.message}`,
    hint: 'check that the database and its archive directory are writable, then retry',
  })

/**
 * Archived threads' older messages under `archive/threads` beside the database file, so a home moved or backed up as a
 * whole keeps them. `None` for an in-memory database or a host without a file system: there is nowhere durable to write.
 */
export const makeMessageArchive = Effect.fn('thread message archive make')(function* () {
  const sql = yield* SqlClient.SqlClient
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)
  if (Option.isNone(fs) || Option.isNone(path)) return Option.none<MessageArchive>()
  const [main] = yield* sql`SELECT file FROM pragma_database_list WHERE name = 'main'`.pipe(Effect.flatMap(decodeDatabaseFiles))
  if (main === undefined || main.file === '') return Option.none<MessageArchive>()
  const directory = path.value.join(path.value.dirname(main.file), 'archive', 'threads')

  const freezable = (options: { readonly before: number; readonly limit: number }) =>
    sql`SELECT t.id FROM threads t
        WHERE t.archived_at IS NOT NULL AND t.archived_at <= ${options.before}
          AND NOT EXISTS (SELECT 1 FROM thread_cold_messages c WHERE c.thread_id = t.id)
          AND (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) > 1
        ORDER BY t.archived_at, t.id LIMIT ${options.limit}`.pipe(
      Effect.flatMap(decodeThreadIds),
      Effect.map(rows => rows.map(row => row.id)),
      Effect.mapError(failed('freezable')),
    )

  const measure = (threads: ReadonlyArray<string>) =>
    Effect.map(
      Effect.forEach(threads, thread =>
        Effect.flatMap(
          sql`SELECT COUNT(*) AS messages, SUM(LENGTH(CAST(parts AS BLOB))) AS bytes FROM messages
              WHERE thread_id = ${thread} AND seq < (SELECT MAX(seq) FROM messages WHERE thread_id = ${thread})`,
          decodeMovedTotals,
        ),
      ),
      totals => ({
        messages: totals.reduce((sum, [row]) => sum + row.messages, 0),
        bytes: totals.reduce((sum, [row]) => sum + (row.bytes ?? 0), 0),
      }),
    ).pipe(Effect.mapError(failed('measure')))

  const freeze = (thread: string) =>
    Effect.gen(function* () {
      const rows: Array<typeof ColdMessage.Type> = []
      const lines: Array<string> = []
      let after = Number.MIN_SAFE_INTEGER
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a page at a time keeps each read short
      while (true) {
        const page = yield* decodeMessages(
          yield* sql`SELECT id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at FROM messages
            WHERE thread_id = ${thread} AND seq > ${after} AND seq < (SELECT MAX(seq) FROM messages WHERE thread_id = ${thread})
            ORDER BY seq LIMIT ${messagePage}`,
        )
        rows.push(...page)
        lines.push(...(yield* Effect.forEach(page, row => encodeLine(row))))
        after = page.at(-1)?.seq ?? after
        if (page.length < messagePage) break
        // Between two reads the server answers whoever waits.
        yield* Effect.yieldNow
      }
      const last = rows.at(-1)
      if (last === undefined) return null
      const now = yield* Clock.currentTimeMillis
      const segment = yield* writeColdSegment({
        directory: path.value.join(directory, new Date(now).toISOString().slice(0, 7)),
        name: `messages-${thread}`,
        lines,
      })
      const file = path.value.relative(directory, segment.file)
      const moved = yield* transaction(
        Effect.gen(function* () {
          // Unarchived since the read: its messages stay, and the segment is only a copy.
          const [still] = yield* decodeArchived(yield* sql`SELECT COUNT(*) AS archived FROM threads WHERE id = ${thread} AND archived_at IS NOT NULL`)
          if (still === undefined || still.archived === 0) return false
          yield* sql`INSERT INTO thread_cold_messages (thread_id, file, rows, sha256, bytes, upto_seq, archived_at)
            VALUES (${thread}, ${file}, ${segment.rows}, ${segment.sha256}, ${segment.bytes}, ${last.seq}, ${now})`
          yield* sql`DELETE FROM messages WHERE thread_id = ${thread} AND seq <= ${last.seq}`

          return true
        }),
      ).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      if (!moved) {
        yield* fs.value.remove(segment.file, { force: true })
        return null
      }
      const frozen: FrozenMessages = {
        messages: rows.length,
        bytes: rows.reduce((sum, row) => sum + utf8.encode(row.parts).length, 0),
        segmentBytes: segment.bytes,
      }

      return frozen
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs.value),
      Effect.provideService(Path.Path, path.value),
      Effect.mapError(failed('message freeze')),
      Effect.withSpan('thread messages freeze', { attributes: { thread } }),
    )

  const recordOf = (thread: string) =>
    Effect.map(Effect.flatMap(sql`SELECT file, rows, sha256 FROM thread_cold_messages WHERE thread_id = ${thread}`, decodeColdRecords), ([recorded]) =>
      Option.fromUndefinedOr(recorded),
    )

  /** Drops the record and its segment once nothing needs them: the rows are back, or the thread is gone. */
  const forget = (thread: string, file: string) =>
    Effect.andThen(sql`DELETE FROM thread_cold_messages WHERE thread_id = ${thread}`, fs.value.remove(path.value.join(directory, file), { force: true }))

  // One restore at a time: two pages opening the same thread must not both read a segment the first one removes.
  const restoring = yield* Semaphore.make(1)

  const restore = (thread: string) =>
    Effect.gen(function* () {
      const recorded = yield* recordOf(thread)
      if (Option.isNone(recorded)) return
      const lines = yield* readColdSegment({ ...recorded.value, file: path.value.join(directory, recorded.value.file) })
      const rows = yield* Effect.forEach(lines, line => decodeLine(line))
      yield* transaction(
        Effect.all([
          Effect.forEach(
            rows,
            row => sql`INSERT OR IGNORE INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
              VALUES (${row.id}, ${row.thread_id}, ${row.seq}, ${row.parts}, ${row.author}, ${row.on_behalf_of}, ${row.chain}, ${row.correlation_id}, ${row.at})`,
            { discard: true },
          ),
          sql`DELETE FROM thread_cold_messages WHERE thread_id = ${thread}`,
          // A read of the turns under way when the messages moved kept them without those messages: they are worked out again.
          sql`DELETE FROM thread_turns WHERE thread_id = ${thread}`,
          sql`DELETE FROM thread_turn_reads WHERE thread_id = ${thread}`,
          sql`DELETE FROM thread_turn_spans WHERE thread_id = ${thread}`,
        ]),
      ).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      yield* fs.value.remove(path.value.join(directory, recorded.value.file), { force: true })
      yield* Effect.logInfo(`threads: restored ${rows.length} message(s) of ${thread} from ${recorded.value.file}`)
    }).pipe(
      restoring.withPermit,
      Effect.provideService(FileSystem.FileSystem, fs.value),
      Effect.provideService(Path.Path, path.value),
      Effect.mapError(failed('message thaw')),
      Effect.withSpan('thread messages thaw', { attributes: { thread } }),
    )

  /** The common read finds no record and takes no permit. */
  const thaw = (thread: string) =>
    Effect.flatMap(recordOf(thread).pipe(Effect.mapError(failed('message thaw'))), recorded => (Option.isNone(recorded) ? Effect.void : restore(thread)))

  const page = (input: PageAsked, read: PageRead): PageRead =>
    Effect.gen(function* () {
      yield* thaw(input.thread)
      const rows = yield* read
      if (rows.length >= input.limit) return rows
      const recorded = yield* recordOf(input.thread).pipe(Effect.mapError(failed('message page')))
      if (Option.isNone(recorded)) return rows
      yield* restore(input.thread)

      return yield* read
    })

  const coldCounts = (threads: ReadonlyArray<string>) =>
    threads.length === 0
      ? Effect.succeed(new Map<string, number>())
      : sql`SELECT thread_id, rows FROM thread_cold_messages WHERE ${sql.in('thread_id', threads)}`.pipe(
          Effect.flatMap(decodeColdCounts),
          Effect.map(rows => new Map(rows.map(row => [row.thread_id, row.rows] as const))),
          Effect.mapError(failed('cold counts')),
        )

  const thawing = (store: ThreadsStore): ThreadsStore => ({
    ...store,
    listMessages: input => page(input, store.listMessages(input)),
    seqAhead: input => Effect.andThen(thaw(input.thread), store.seqAhead(input)),
    searchMessages: input => Effect.andThen(thaw(input.thread), store.searchMessages(input)),
    searchEntries: input => Effect.andThen(thaw(input.thread), store.searchEntries(input)),
    messageSizes: input => Effect.andThen(thaw(input.thread), store.messageSizes(input)),
    listTurns: input => Effect.andThen(thaw(input.thread), store.listTurns(input)),
    setArchived: input => (input.archivedAt === null ? Effect.andThen(thaw(input.thread), store.setArchived(input)) : store.setArchived(input)),
    messageCounts: threads =>
      Effect.gen(function* () {
        const hot = yield* store.messageCounts(threads)
        const cold = yield* coldCounts(threads)

        return new Map([...hot].map(([thread, counts]) => [thread, { messages: counts.messages + (cold.get(thread) ?? 0), lastSeq: counts.lastSeq }] as const))
      }),
    purge: (thread, at) =>
      Effect.gen(function* () {
        const purged = yield* store.purge(thread, at)
        if (!purged.purged) return purged
        const recorded = yield* recordOf(thread).pipe(Effect.mapError(failed('purge')))
        if (Option.isSome(recorded)) yield* forget(thread, recorded.value.file).pipe(Effect.mapError(failed('purge')))

        return purged
      }),
  })

  const made: MessageArchive = { freezable, measure, freeze, thaw, page, thawing }

  return Option.some(made)
})
