import { Clock, Effect, Semaphore } from 'effect'
import type { EverywhereRow, LeaseStore, TypingRow } from './store.ts'

/**
 * The thread list's rows and "Here now" (M11, M17) as one process reads them for everyone (PR #82 review, should-fix 3).
 * Each `presence.overview` follower used to re-read the leases and every thread's read right on every notice and every
 * 10 s tick, so one move cost each follower one `threads.get` per thread on the board: about a thousand kernel calls for
 * fifty people on twenty threads. The leases are the same for every reader, so they are read once per change here and
 * shared; what differs per reader (its read rights, the names it may resolve) stays with that reader (`Reader`).
 */

/** The leases and typing flags on every thread, as one read found them: the same for every reader. */
export interface Board {
  readonly rows: ReadonlyArray<EverywhereRow>
  readonly typed: ReadonlyArray<TypingRow>
  /**
   * The newest bus offset this board holds the change of: the head was read before the leases, and every notice is
   * published after its write, so a notice at or below it finds nothing new.
   */
  readonly covers: number
  /**
   * When the first of its leases leaves the fresh window or its first typing flag lapses. Nothing else changes the board
   * without a notice (a quiet lease coming back announces itself), so before then a re-read finds the same rows.
   */
  readonly until: number
}

export interface BoardOptions {
  readonly store: LeaseStore
  /** The bus's newest offset (`EventBusShape.head`): all a board needs of the bus, so it takes no import of it. */
  readonly bus: { readonly head: Effect.Effect<number> }
  readonly staleAfterMillis: number
  readonly ttlMillis: number
  readonly limit: number
}

/**
 * One board per process, re-read only when a reader needs a change it does not hold yet (`at`), or when time moved past
 * its `until`. Reads are one at a time, so fifty followers woken by one notice share the read the first one made.
 */
export const makeBoards = Effect.fn('presence boards')(function* (options: BoardOptions) {
  const lock = yield* Semaphore.make(1)
  let latest: Board | undefined
  const window = Math.min(options.staleAfterMillis, options.ttlMillis)

  const read = Effect.gen(function* () {
    const covers = yield* options.bus.head
    const now = yield* Clock.currentTimeMillis
    const [rows, typed] = yield* Effect.all([
      options.store.everywhere({ now, freshAfter: now - options.staleAfterMillis, limit: options.limit }),
      options.store.typists(now),
    ])
    let until = Number.POSITIVE_INFINITY
    for (const row of rows) until = Math.min(until, row.seen_at + window)
    for (const row of typed) until = Math.min(until, row.until)

    return { rows, typed, covers, until } satisfies Board
  })

  /** The board holding every change up to the bus offset `need`; `Infinity` forces a read (a reader that lagged). */
  const at = (need: number) =>
    Semaphore.withPermit(lock)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (latest !== undefined && latest.covers >= need && now < latest.until) return latest
        const board = yield* read
        latest = board

        return board
      }),
    )

  return { at }
})

export type Boards = Effect.Success<ReturnType<typeof makeBoards>>

/** How long a reader trusts a read right or a name it looked up, when no membership change came to say otherwise. */
export const readerTrustMillis = 60_000

/** How many threads' rights one reader remembers: past it, it starts over rather than grow with a long-lived tab. */
const rememberedThreads = 1_000

/** One reader's answer about a thread: whether it may stand on its rows, and its title when it may. */
export interface RowsAnswer {
  readonly allowed: boolean
  readonly title: string | undefined
}

/**
 * What one reader (one `presence.overview` follower, or one `presence.here` call) learned as itself, and only for
 * itself: the read right and title of each thread, asked once (`threads.get`) and trusted until a membership or sharing
 * change (the members plugin's notice) or `readerTrustMillis`, whichever comes first; and the faces its last answer named.
 * Nothing here is shared between readers, so one reader's rights never decide another's rows.
 */
export class Reader<Named> {
  private readonly rights = new Map<string, { readonly answer: RowsAnswer; readonly at: number }>()
  private naming: { readonly key: string; readonly at: number; readonly named: Named } | undefined
  /**
   * How many membership or sharing changes this reader was told of. An answer asked before the latest one may have been
   * decided on the rights it took away (the call was under way when the change came), so it answers the read that asked
   * it and is not remembered: the next read asks again.
   */
  private changes = 0

  /** A membership or sharing change: every right is asked again, and every name with it. */
  forget() {
    this.changes += 1
    this.rights.clear()
    this.naming = undefined
  }

  /** Whether this reader was told it may not read a thread: a notice about that thread changes nothing it sees. */
  denies(thread: string) {
    return this.rights.get(thread)?.answer.allowed === false
  }

  /** The right to a thread, asked with `ask` only when unknown or older than `readerTrustMillis`. */
  rightOf<E, R>(thread: string, now: number, ask: Effect.Effect<RowsAnswer, E, R>) {
    const known = this.rights.get(thread)
    if (known !== undefined && now - known.at < readerTrustMillis) return Effect.succeed(known)
    const asked = this.changes
    return Effect.map(ask, answer => {
      const fresh = { answer, at: now }
      if (asked !== this.changes) return fresh
      if (this.rights.size >= rememberedThreads) this.rights.clear()
      this.rights.set(thread, fresh)
      return fresh
    })
  }

  /** The faces named for this set of faces (`key`), named again with `name` only when the set changed or went old. */
  namedFor<E, R>(key: string, now: number, name: Effect.Effect<Named, E, R>) {
    const known = this.naming
    if (known !== undefined && known.key === key && now - known.at < readerTrustMillis) return Effect.succeed({ named: known.named, at: known.at })
    const asked = this.changes
    return Effect.map(name, named => {
      if (asked === this.changes) this.naming = { key, at: now, named }
      return { named, at: now }
    })
  }
}
