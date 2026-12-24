import { Host } from '@notrecode/host'
import type { KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { type Migration, migrate } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { ServerStop, StopsAnswer, StopsQuery } from './stops-contracts.ts'
import { StopWork } from './stops-contracts.ts'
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
]

export interface StopsOptions {
  /** A stretch shorter than this is ordinary work and not kept. Default 250. */
  readonly minMillis?: number
  /** Stops kept at most, newest first. Default 20 000. */
  readonly maxStops?: number
  /** The clock work is timed with. Default the platform's `performance.now`. */
  readonly now?: () => number
}

/** How often the recorder looks. A stop is known to this precision. */
const tickMillis = 100
/** A stop is written with the others of the last seconds: writing each at once would add to the next one. */
const writeEveryMillis = 5_000
/** Pieces of work named per stop, longest first. */
const maxWork = 5

const Work = Schema.fromJsonString(Schema.Array(StopWork))
const encodeWork = Schema.encodeEffect(Work)
const decodeWork = Schema.decodeUnknownEffect(Work)

const toStoreError = (error: { readonly message: string }) => new TraceStoreError({ reason: `server stops query failed: ${error.message}` })

interface StopRow {
  readonly at_ms: number
  readonly ms: number
  readonly load: number | null
  readonly pid: number | null
  readonly work: string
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
  const now = options.now ?? (() => performance.now())
  const running = makeRunningWork(now)
  // The recorder's own waits are real time, also in a test that moves its clock.
  const realTime = Effect.provideService(Clock.Clock, Clock.Clock.defaultValue())
  const pending: Array<ServerStop> = []
  let last = now()

  const look = Effect.gen(function* () {
    const at = now()
    const ms = Math.round(at - last - tickMillis)
    last = at
    if (ms < minMillis) return running.clear()
    const work = running.take().flatMap(piece => (piece.ms < 1 ? [] : [{ ...piece, ms: Math.round(piece.ms) }]))
    const load = yield* host.loadAverage
    const ended = yield* Clock.currentTimeMillis
    const stop = { at: Math.max(0, ended - ms), ms, load: load?.[0] ?? null, pid: host.pid === 0 ? null : host.pid, work: work.slice(0, maxWork) }
    pending.push(stop)
  })

  const write = Effect.gen(function* () {
    if (pending.length === 0) return
    // Taken here, because a stop may arrive while these are written.
    const stops = pending.splice(0)
    yield* Effect.gen(function* () {
      for (const stop of stops)
        yield* sql`INSERT INTO server_stops (at_ms, ms, load, pid, work) VALUES (${stop.at}, ${stop.ms}, ${stop.load}, ${stop.pid}, ${yield* encodeWork(stop.work)})`
      yield* sql`DELETE FROM server_stops WHERE id <= (SELECT MAX(id) FROM server_stops) - ${maxStops}`
    }).pipe(
      sql.withTransaction,
      // Kept for the next turn; a database that stays away must not grow this for ever.
      Effect.tapError(() => Effect.sync(() => void pending.splice(0, pending.length, ...[...stops, ...pending].slice(-1_000)))),
    )
  })

  const read = Effect.fn('server stops read')(function* (input: StopsQuery) {
    yield* write
    const until = yield* Clock.currentTimeMillis
    const since = input.since ?? Math.max(0, until - 3_600_000)
    const rows = yield* sql<StopRow>`SELECT at_ms, ms, load, pid, work FROM server_stops WHERE at_ms >= ${since} ORDER BY id DESC`
    const stops = yield* Effect.forEach(rows, row =>
      Effect.map(decodeWork(row.work), (work): ServerStop => ({ at: row.at_ms, ms: row.ms, load: row.load, pid: row.pid, work })),
    )
    const totalMs = stops.reduce((sum, stop) => sum + stop.ms, 0)
    const answer: StopsAnswer = {
      since,
      until,
      count: stops.length,
      totalMs,
      longestMs: stops.reduce((longest, stop) => Math.max(longest, stop.ms), 0),
      msPerMinute: until > since ? Math.round((totalMs * 60_000) / (until - since)) : 0,
      unnamedMs: Math.max(0, totalMs - stops.flatMap(stop => stop.work).reduce((sum, work) => sum + work.ms, 0)),
      work: totalsOf(stops).slice(0, 10),
      stops: (input.sort === 'newest' ? stops : stops.toSorted((left, right) => right.ms - left.ms)).slice(0, input.limit ?? 20),
    }

    return answer
  }, Effect.mapError(toStoreError))

  /** Looks and writes until a newer generation does, which would count each stop twice; what is left is written when the scope closes. */
  const watch = Effect.fn('server stops watch')(function* (handle: Pick<KernelHandleShape, 'retired'>) {
    yield* Effect.addFinalizer(() => Effect.ignore(write))
    yield* look.pipe(repeatWhileCurrent(handle, tickMillis, { waitFirst: true }), realTime, Effect.forkScoped)
    yield* Effect.ignore(write).pipe(repeatWhileCurrent(handle, writeEveryMillis, { waitFirst: true }), realTime, Effect.forkScoped)
  })

  return { context: running.context, look, read, watch }
})
