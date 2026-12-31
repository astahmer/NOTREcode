import { Host } from '@notrecode/host'
import type { KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { type Migration, migrate } from '@notrecode/storage'
import { StatementCounts } from '@notrecode/storage/statement-counts'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { ServerStop, StopCause, StopsAnswer, StopsQuery } from './stops-contracts.ts'
import { Stop, StopPrograms, StopUsed, StopWork } from './stops-contracts.ts'
import { causeOf, collectedWithin, type Collection, useBetween } from './stop-causes.ts'
import { makeRunningWork } from './running-work.ts'
import { TraceStoreError } from './traces-contracts.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001_server_stops',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE server_stops (
        id INTEGER PRIMARY KEY,
        at_ms INTEGER NOT NULL,
        ms INTEGER NOT NULL,
        load REAL,
        pid INTEGER,
        work TEXT NOT NULL
      )`
    }),
  },
  {
    id: '002_what_the_process_did',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE server_stops ADD COLUMN used TEXT`
    }),
  },
  // Databases also hold `003_how_many_and_the_longest`, a step that is gone: a new one needs another id, or they skip it.
  {
    id: '004_whose_stop',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE server_stops ADD COLUMN server INTEGER`
    }),
  },
  // Older databases also hold `005_what_a_second_thread_saw` and `006_the_watch_for_the_blocked_call`: the column `seen` and
  // the table `server_stops_watch`, which nothing reads any more. They stay, so that an older version can still be put back.
  {
    id: '007_the_largest_programs_around_it',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE server_stops ADD COLUMN programs TEXT`
    }),
  },
]

/** The largest programs between two readings of the machine's processes, `from` and `to` in epoch milliseconds. */
export interface ProgramsRead {
  readonly from: number
  readonly to: number
  readonly programs: StopPrograms['top']
  readonly restPercent: number
}

export interface StopsOptions {
  /** A stretch shorter than this is ordinary work and not kept. Default 250. */
  readonly minMillis?: number
  /** Stops kept at most, newest first. Default 20 000. */
  readonly maxStops?: number
  /** Whether this process is the server: every `notre` program on the home writes its stops to the same table. Default true. */
  readonly server?: boolean
  /** The clock work is timed with. Default the platform's `performance.now`. */
  readonly now?: () => number
}

/** How often the recorder looks. A stop is known to this precision. */
const tickMillis = 100
/** A stop is written with the others of the last seconds: writing each at once would add to the next one. */
const writeEveryMillis = 5_000
/** Stops read at once by `traces.stops`, newest first. */
const readPage = 200
/** A stop whose half minute nobody has read by then gets no programs. */
const programsWithinMillis = 120_000
/** Pieces of work named per stop, longest first. */
const maxWork = 5

/**
 * Work as the table keeps it. At a restart the older server still writes its stops while the new one reads them, so a
 * migration cannot bring them all up to date: a field added to `StopWork` is unknown here where a stop does not have it.
 */
const KeptWork = Schema.Struct({
  ...StopWork.fields,
  times: StopWork.fields.times.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  longestMs: StopWork.fields.longestMs.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})
const Work = Schema.fromJsonString(Schema.Array(KeptWork))
const encodeWork = Schema.encodeEffect(Work)
const Use = Schema.fromJsonString(StopUsed)
const encodeUse = Schema.encodeEffect(Use)
const decodeUse = Schema.decodeUnknownEffect(Use)
const Programs = Schema.fromJsonString(StopPrograms)
const encodePrograms = Schema.encodeEffect(Programs)
const decodePrograms = Schema.decodeUnknownEffect(Programs)
const { fields } = Stop
const StopRow = Schema.Struct({
  at_ms: fields.at,
  ms: fields.ms,
  load: fields.load,
  pid: fields.pid,
  work: Work,
  used: Schema.NullOr(Schema.String),
  server: Schema.NullOr(Schema.BooleanFromBit),
  programs: Schema.NullOr(Schema.String),
})
const decodeRow = Schema.decodeUnknownEffect(StopRow)

const toStoreError = (error: { readonly message: string }) => new TraceStoreError({ reason: `server stops query failed: ${error.message}` })

const stopOf = Effect.fnUntraced(function* (row: typeof StopRow.Type) {
  // Another version may read other things of the process; the stop itself still counts, its cause is then unknown.
  const used = row.used === null ? null : yield* decodeUse(row.used).pipe(Effect.orElseSucceed(() => null))
  const programs = row.programs === null ? null : yield* decodePrograms(row.programs).pipe(Effect.orElseSucceed(() => null))
  const stop: ServerStop = {
    at: row.at_ms,
    ms: row.ms,
    load: row.load,
    pid: row.pid,
    server: row.server,
    cause: causeOf({ ms: row.ms, used }),
    used,
    work: row.work,
    programs,
  }

  return stop
})

/** A stop not yet written: collections of memory are heard of only after it, so theirs is added when it is written. */
interface PendingStop extends Omit<ServerStop, 'cause' | 'programs'> {
  readonly from: number
  readonly to: number
}

const withCollections = (stop: PendingStop, collections: ReadonlyArray<Collection>): PendingStop => {
  if (stop.used === null) return stop
  // A stop put back after a failed write keeps what was added the first time.
  const collectMs = Math.max(stop.used.collectMs, Math.round(collectedWithin(collections, stop.from, stop.to)))

  return { ...stop, used: { ...stop.used, collectMs } }
}

/** The time of each piece of work over all stops, longest first. */
const totalsOf = (stops: ReadonlyArray<ServerStop>) => {
  const totals = new Map<string, { name: string; caller: string | null; totalMs: number; stops: number }>()
  for (const work of stops.flatMap(stop => stop.work)) {
    const key = `${work.caller ?? ''}\n${work.name}`
    const total = totals.get(key) ?? { name: work.name, caller: work.caller, totalMs: 0, stops: 0 }
    totals.set(key, { ...total, totalMs: total.totalMs + work.ms, stops: total.stops + 1 })
  }
  return [...totals.values()].toSorted((left, right) => right.totalMs - left.totalMs)
}

const timeOf = (stops: ReadonlyArray<ServerStop>) => ({
  totalMs: stops.reduce((sum, stop) => sum + stop.ms, 0),
  longestMs: stops.reduce((longest, stop) => Math.max(longest, stop.ms), 0),
})

const causesOf = (stops: ReadonlyArray<ServerStop>) => {
  const causes = new Map<StopCause | null, { cause: StopCause | null; totalMs: number; stops: number }>()
  for (const { cause, ms } of stops) {
    const total = causes.get(cause) ?? { cause, totalMs: 0, stops: 0 }
    causes.set(cause, { cause, totalMs: total.totalMs + ms, stops: total.stops + 1 })
  }
  return [...causes.values()].toSorted((left, right) => right.totalMs - left.totalMs)
}

/**
 * Records each stretch in which the server's one thread answered nobody, with what it was running. The trace store
 * cannot tell this afterwards: it keeps about a quarter of an hour on a busy server, and a span says how long a call
 * took with its waiting, not who held the thread.
 */
export const makeStops = Effect.fn('server stops make')(function* (options: StopsOptions = {}) {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'observability-stops', migrations })
  const host = yield* Host
  const minMillis = Math.max(1, options.minMillis ?? 250)
  const maxStops = Math.max(1, options.maxStops ?? 20_000)
  const server = options.server ?? true
  const now = options.now ?? (() => performance.now())
  const running = makeRunningWork(now)
  yield* StatementCounts.listen(sql, running.statement)
  // The recorder's own waits are real time, also in a test that moves its clock.
  const realTime = Effect.provideService(Clock.Clock, Clock.Clock.defaultValue())
  const pending: Array<PendingStop> = []
  const collections: Array<Collection> = []
  yield* host.onCollection(collection => void collections.push(collection))
  let last = { at: now(), used: yield* host.processUse }
  /** The server's written stops whose half minute is not read yet, and when each ended. */
  const unread: Array<{ readonly id: number; readonly ended: number }> = []

  const look = Effect.gen(function* () {
    const at = now()
    const { at: from, used: before } = last
    const ms = Math.round(at - from - tickMillis)
    // Read at every look, so that what ordinary work used is not counted for the next stop.
    const after = yield* host.processUse
    last = { at, used: after }
    if (ms < minMillis) return running.clear()
    const work = running.take().flatMap(piece => (piece.ms < 1 ? [] : [{ ...piece, ms: Math.round(piece.ms), longestMs: Math.round(piece.longestMs) }]))
    const load = yield* host.loadAverage
    const ended = yield* Clock.currentTimeMillis
    pending.push({
      at: Math.max(0, ended - ms),
      ms,
      load: load?.[0] ?? null,
      pid: host.pid === 0 ? null : host.pid,
      server,
      work: work.slice(0, maxWork),
      from,
      to: at,
      used: before === undefined || after === undefined ? null : useBetween(before, after),
    })
  })

  const write = Effect.gen(function* () {
    const heard = collections.splice(0)
    // One that ended after the last look may belong to a stop nobody has seen yet.
    collections.push(...heard.filter(({ startMs, ms }) => startMs + ms > last.at))
    if (pending.length === 0) return
    // Taken here, because a stop may arrive while these are written.
    const stops = pending.splice(0).map(stop => withCollections(stop, heard))
    const written = yield* Effect.gen(function* () {
      const ids = yield* Effect.forEach(stops, stop =>
        Effect.gen(function* () {
          const [row] = yield* sql<{
            readonly id: number
          }>`INSERT INTO server_stops (at_ms, ms, load, pid, server, work, used) VALUES (${stop.at}, ${stop.ms}, ${stop.load}, ${stop.pid}, ${stop.server === true ? 1 : 0}, ${yield* encodeWork(stop.work)}, ${stop.used === null ? null : yield* encodeUse(stop.used)}) RETURNING id`

          return row === undefined ? [] : [{ id: row.id, ended: stop.at + stop.ms }]
        }),
      )
      yield* sql`DELETE FROM server_stops WHERE id <= (SELECT MAX(id) FROM server_stops) - ${maxStops}`

      return ids.flat()
    }).pipe(
      sql.withTransaction,
      // Kept for the next turn; a database that stays away must not grow this for ever.
      Effect.tapError(() => Effect.sync(() => void pending.splice(0, pending.length, ...[...stops, ...pending].slice(-1_000)))),
    )
    if (server) unread.push(...written)
  })

  /** Adds the largest programs to the stops that wait for them. Asks only while one does, so a calm server asks nothing. */
  const namePrograms = Effect.fnUntraced(function* (ask: Effect.Effect<ProgramsRead | null>) {
    if (unread.length === 0) return
    // Taken here, because a stop may be written while these are named.
    const stops = unread.splice(0)
    const oldest = (yield* Clock.currentTimeMillis) - programsWithinMillis
    const found = yield* ask
    // One that ended after the last reading waits for the next.
    unread.push(...stops.filter(({ ended }) => ended > Math.max(oldest, found?.to ?? 0)))
    const inside = found === null ? [] : stops.filter(({ ended }) => ended > found.from && ended <= found.to)
    if (found === null || inside.length === 0) return
    const programs = yield* encodePrograms({ overMs: found.to - found.from, top: found.programs, restPercent: found.restPercent })
    yield* Effect.forEach(inside, ({ id }) => sql`UPDATE server_stops SET programs = ${programs} WHERE id = ${id}`).pipe(
      sql.withTransaction,
      Effect.tapError(() => Effect.sync(() => void unread.push(...inside))),
    )
  })

  const read = Effect.fn('server stops read')(function* (input: StopsQuery) {
    yield* write
    const until = yield* Clock.currentTimeMillis
    const since = input.since ?? Math.max(0, until - 3_600_000)
    // Along the ids from the newest, a page at a time, until a whole page is older than the period: stops are written in
    // the order they happen, give or take the few seconds one waits to be written. A read of the whole table, 20,000 stops
    // with their text, held the server 470 ms from a cold disk (live, 2026-12-28), so asking about stops caused one.
    const rows: Array<{ readonly id: number; readonly at_ms: number }> = []
    let before = Number.MAX_SAFE_INTEGER
    for (;;) {
      const page = yield* sql<{
        readonly id: number
        readonly at_ms: number
      }>`SELECT id, at_ms, ms, load, pid, server, work, used, programs FROM server_stops WHERE id < ${before} ORDER BY id DESC LIMIT ${readPage}`
      rows.push(...page.filter(row => row.at_ms >= since))
      const last = page.at(-1)
      if (last === undefined || page.length < readPage || page.every(row => row.at_ms < since)) break
      before = last.id
    }
    const [kept, unreadable] = yield* Effect.partition(rows, row => Effect.flatMap(decodeRow(row), stopOf))
    // One nobody says is another program's counts as the server's: at a restart the older server still writes such ones.
    const stops = kept.filter(stop => stop.server !== false)
    const others = kept.filter(stop => stop.server === false)
    const { totalMs } = timeOf(stops)
    const answer: StopsAnswer = {
      since,
      until,
      count: stops.length,
      ...timeOf(stops),
      unsure: stops.filter(stop => stop.server === null).length,
      others: { count: others.length, ...timeOf(others), work: totalsOf(others).slice(0, 10) },
      msPerMinute: until > since ? Math.round((totalMs * 60_000) / (until - since)) : 0,
      unnamedMs: Math.max(0, totalMs - stops.flatMap(stop => stop.work).reduce((sum, work) => sum + work.ms, 0)),
      unreadable: unreadable.length,
      causes: causesOf(stops),
      work: totalsOf(stops).slice(0, 10),
      stops: (input.sort === 'newest' ? stops : stops.toSorted((left, right) => right.ms - left.ms)).slice(0, input.limit ?? 20),
    }

    return answer
  }, Effect.mapError(toStoreError))

  /** Looks and writes until a newer generation does, which would count each stop twice; what is left is written when the scope closes. */
  const watch = Effect.fn('server stops watch')(function* (
    handle: Pick<KernelHandleShape, 'retired'>,
    programs: Effect.Effect<ProgramsRead | null> = Effect.succeed(null),
  ) {
    const end = Effect.sync(running.end)
    yield* Effect.addFinalizer(() => Effect.andThen(end, Effect.ignore(write)))
    const looks = look.pipe(repeatWhileCurrent(handle, tickMillis, { waitFirst: true }))
    yield* looks.pipe(Effect.ensuring(end), realTime, Effect.forkScoped)
    yield* Effect.andThen(Effect.ignore(write), Effect.ignore(namePrograms(programs))).pipe(
      repeatWhileCurrent(handle, writeEveryMillis, { waitFirst: true }),
      realTime,
      Effect.forkScoped,
    )
  })

  return { context: running.context, look, read, namePrograms, watch }
})
