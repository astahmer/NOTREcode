import { JjState } from '@notrecode/runtime-contracts/jj-state'
import { Cause, Deferred, Effect, Exit, FileSystem, Option, Path, Scope } from 'effect'

/**
 * How long the first answer for a repository with nothing held waits for jj: past it the board answers with the work
 * files alone and says the commits are `unread`. The call waits for it (`readBoard`), never a shared read.
 */
export const firstReadWaitMs = 1000

/**
 * How long a call waits for the refreshes it found behind when the process ends after its answer (`HostLifetime.submitOnly`,
 * the CLI's short calls). No server remains to finish them, so the call waits up to this limit.
 */
export const shortProcessWaitMs = 30_000

/**
 * The widest changelog window the work panel offers (90 days). A refresh never reads further back than this from the window
 * a call asked for, so a value held for a wide window is not widened without end.
 */
const widestWindow = 90 * 24 * 60 * 60 * 1000

/**
 * Whether the commits behind a board answer are the repository's current ones: `current` when they were read at the
 * repository's present state (or, if heads are unavailable, by a refresh started after the call), `behind` when the repository moved since
 * and a refresh runs behind the answer, `unread` when nothing was read yet and the answer is the work files alone.
 */
export type CommitsState = 'current' | 'behind' | 'unread'

/** The state a board answer is in when several of its reads are: `unread` beats `behind`, which beats `current`. */
export const worstCommitsState = (states: ReadonlyArray<CommitsState>): CommitsState =>
  states.includes('unread') ? 'unread' : states.includes('behind') ? 'behind' : 'current'

/** What one read of a repository's commits answered with, and the state it is in. */
export interface HistoryAnswer<H> {
  readonly value: Option.Option<H>
  readonly state: CommitsState
  /** The reason the last refresh failed, kept beside the older value it could not replace; null when it did not fail. */
  readonly error: string | null
}

/**
 * What a read covers: the revisions and paths it names, and the window it starts at (`null` when it has no window). A held
 * value covers a read when it holds every revision and path, and its window starts at or before the read's.
 */
export interface HistoryCovers {
  readonly revs: ReadonlyArray<string>
  readonly paths: ReadonlyArray<string>
  readonly since: number | null
}

export interface HistoryRequest<H, E, R> {
  readonly root: string
  /** The read's identity: the repository, its roots and whether it has the changelog. Each key holds one value. */
  readonly key: string
  readonly covers: HistoryCovers
  /** The answer from a cache that outlives the process, used when nothing is held yet. */
  readonly cached: Effect.Effect<Option.Option<H>>
  /** The full read from the window it is given (`null` without one); the only one that touches jj. */
  readonly refresh: (since: number | null) => Effect.Effect<H, E, R>
}

interface Held<H> {
  /** The operation heads the value was read at. */
  readonly heads: string
  /** When the refresh started, for repositories where jj's operation heads cannot be read. */
  readonly startedAt: number
  /** What the refresh covered: its window is the one it was given, which is the widest its callers asked for. */
  readonly covers: HistoryCovers
  readonly value: H
}

interface Run {
  readonly startedAt: number
  readonly done: Deferred.Deferred<void>
}

interface Kept<H, E, R> {
  /** The latest request of the key: the refresh `settle` waits for is this one's. */
  request: HistoryRequest<H, E, R>
  held: Held<H> | undefined
  /** The message of the last refresh that failed, cleared by the next one that works. */
  failure: string | null
  inflight: Run | undefined
}

/** The window a refresh reads from: the older of the held window and the asked one, never further back than the widest. */
const refreshSince = (asked: number | null, held: number | null | undefined): number | null => {
  if (asked === null) return null
  const older = Math.min(held ?? asked, asked)

  return Math.max(older, asked - widestWindow)
}

/** Whether a held window starts at or before the asked one. */
const coversSince = (held: number | null, asked: number | null) => asked === null || (held !== null && held <= asked)

/**
 * The jj part of the board, held per key (repository, roots, changelog flag). Reads never wait: an answer comes at once from
 * what is held or cached, and a refresh runs behind it when the repository moved. `settle` waits, for one call, for a refresh
 * that started after the call asked, at most two refreshes in all. A failed refresh keeps the older value and its reason.
 * Refreshes are forked into the given scope; an interrupted one frees its slot and completes its waiters.
 */
export const makeBoardHistory = <H, E = never, R = never>(options: {
  readonly scope: Scope.Scope
  /** How many idle answers stay held. Callers must still be able to join every running refresh. */
  readonly atMost: number
  readonly describe?: (error: unknown) => string
}) => {
  const kept = new Map<string, Kept<H, E, R>>()
  const describe = options.describe ?? ((error: unknown) => (error instanceof Error ? error.message : String(error)))
  let clock = 0

  const evict = () => {
    if (kept.size <= options.atMost) return
    // Map order follows the last read. A finishing refresh adds at most one idle answer.
    const idle = [...kept].filter(([, entry]) => entry.inflight === undefined)
    const oldest = idle[0]
    if (oldest !== undefined && idle.length > options.atMost) kept.delete(oldest[0])
  }

  /** The entry of a key, made when missing; its latest request is the one given. */
  const touch = (request: HistoryRequest<H, E, R>) => {
    const entry: Kept<H, E, R> = kept.get(request.key) ?? { request, held: undefined, failure: null, inflight: undefined }
    entry.request = request
    kept.delete(request.key)
    kept.set(request.key, entry)

    return entry
  }

  /** The refresh of a key: the one running (joined), else a new one started at `heads`, reading the window it needs. */
  const start = (entry: Kept<H, E, R>, heads: string): Effect.Effect<Run, never, R> =>
    Effect.suspend(() => {
      if (entry.inflight !== undefined) return Effect.succeed(entry.inflight)
      const request = entry.request
      const since = refreshSince(request.covers.since, entry.held?.covers.since)
      const run: Run = { startedAt: ++clock, done: Deferred.makeUnsafe<void>() }
      entry.inflight = run
      const body = Effect.exit(request.refresh(since)).pipe(
        Effect.tap(exit =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) {
              entry.held = {
                heads,
                startedAt: run.startedAt,
                covers: { revs: request.covers.revs, paths: request.covers.paths, since },
                value: exit.value,
              }
              entry.failure = null
            } else {
              entry.failure = `${describe(Cause.squash(exit.cause))} Read again to try once more.`
            }
          }),
        ),
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => {
              entry.inflight = undefined
              evict()
            }),
            Deferred.succeed(run.done, undefined),
          ),
        ),
      )

      return Effect.as(Effect.forkIn(body, options.scope), run)
    })

  const coversAll = (held: Held<H>, wanted: HistoryCovers) =>
    wanted.revs.every(rev => held.covers.revs.includes(rev)) &&
    wanted.paths.every(path => held.covers.paths.includes(path)) &&
    coversSince(held.covers.since, wanted.since)

  const headsOf = (root: string) => Effect.map(JjState.operationHeads(root), heads => Option.getOrElse(heads, () => 'unknown'))

  // A refresh can finish and then the repository can move again before this call reads its answer.
  // Only rely on the start of the refresh when we cannot compare the operation heads.
  const current = (held: Held<H>, wanted: HistoryCovers, heads: string, asked: number | undefined) =>
    coversAll(held, wanted) && (heads === 'unknown' ? asked !== undefined && held.startedAt > asked : held.heads === heads)

  /**
   * One answer for a call, which never waits. `current` when the held value covers this read and was taken at the present
   * heads, or, without heads, by a refresh that started after `asked`. Otherwise the held or
   * cached value, `behind`, with a refresh started behind it; with nothing known, `unread` and the refresh behind it.
   */
  const read = (request: HistoryRequest<H, E, R>, asked?: number): Effect.Effect<HistoryAnswer<H>, never, R | FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const heads = yield* headsOf(request.root)
      // Another caller can finish its refresh during the disk read. Pick up its answer before starting more work.
      const cached = kept.get(request.key)?.held === undefined ? yield* request.cached : Option.none<H>()
      const entry = touch(request)
      const held = entry.held
      if (held !== undefined && current(held, request.covers, heads, asked)) {
        return { value: Option.some(held.value), state: 'current', error: entry.failure }
      }
      yield* start(entry, heads)
      const value = held !== undefined ? Option.some(held.value) : cached

      return { value, state: Option.isSome(value) ? 'behind' : 'unread', error: entry.failure }
    })

  /**
   * Waits, for a call that asked at `asked`, until a refresh that started after it has ended: one running since before it is
   * awaited first, then one more is started and awaited. A key never read has nothing to wait for.
   */
  const settle = (key: string, asked: number, root: string): Effect.Effect<void, never, R | FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const entry = kept.get(key)
      if (entry === undefined) return
      // The heads are read before the check, not between the check and `start`: reading them yields, and a refresh in
      // flight can finish in that gap, which would start a second one for nothing.
      const heads = yield* headsOf(root)
      if (entry.held !== undefined && current(entry.held, entry.request.covers, heads, asked)) return
      let run = yield* start(entry, heads)
      if (run.startedAt <= asked) {
        yield* Deferred.await(run.done)
        const again = yield* headsOf(root)
        if (entry.held !== undefined && current(entry.held, entry.request.covers, again, asked)) return
        run = yield* start(entry, again)
      }
      yield* Deferred.await(run.done)
    })

  /** The clock now: a call takes it before its first read and passes it to `read` and `settle`. */
  const mark = () => clock

  return { read, settle, mark }
}
