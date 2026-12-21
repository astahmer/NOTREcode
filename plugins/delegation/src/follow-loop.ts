import { Cause, Duration, Effect, Ref, Schedule } from 'effect'

/**
 * The restart rule of a loop that must run for a whole serve's life — the follower of child runs, the stalled sweep — so
 * that neither a broken database nor a server handing over can leave the work it exists for undone.
 *
 * Two things were wrong with the rule as written inline, `Effect.catchCause(log).pipe(Effect.repeat(spaced))`
 * (2026-12-20). `catchCause` catches an interruption too, so a loop whose server was draining swallowed its own stop and
 * restarted: every restart read the follow cursor from a database that process had already closed, and a closed SQLite
 * handle fails without a result code — `~/.notrecode/logs/serve.log` holds 3 673 `delegation: following child runs
 * stopped; it restarts` lines, 3 614 of them the bare `read follow cursor: effect/sql/SqlError: Failed to prepare
 * statement` and 58 `Failed to execute statement`, while one names what the rest lost: `database is not open`. And a
 * restart that can never work read exactly like one that would, so a follow that had stopped reporting a child's late
 * failure was indistinguishable from one that was following.
 *
 * So: a cause carrying an interruption ends the loop and its fiber. A failure restarts it after `every`, and the misses are counted — the
 * first `reportEach` read one by one, every doubling after that (4, 8, 16, …) at error level, where `silent` names what
 * nobody hears meanwhile. A success after any miss says following is back, counts the attempts it missed, and starts the
 * count again.
 */
export interface KeepFollowingOptions {
  /** What stopped, with the plugin's own prefix: `delegation: following child runs stopped`. */
  readonly stopped: string
  /** What it says once it runs again: `delegation: following child runs resumed`. */
  readonly resumed: string
  /** What nobody hears while it stays stopped: the reports the loop exists to make. */
  readonly silent: string
  /** How long to wait before trying again. */
  readonly every: Duration.Input
  /** How many consecutive failures read one by one as warnings before the rest read at error level. Default 3. */
  readonly reportEach?: number
}

/** The most of a cause's message a log line carries: enough to name `database is not open`, never a whole stack. */
const maxDetail = 200

/** The error a cause failed with, as one bounded line: an error's message, never its fields (a failure may carry a token). */
const detailOf = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  const message = typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : String(error)
  return message.length <= maxDetail ? message : `${message.slice(0, maxDetail - 1)}…`
}

/** Whether a miss is reported: the first few one by one, then 4, 8, 16 …, never one line per attempt for hours. */
const reports = (missed: number, reportEach: number) => missed <= reportEach || (missed & (missed - 1)) === 0

export const keepFollowing =
  (options: KeepFollowingOptions) =>
  <A, E, R>(loop: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> => {
    const reportEach = options.reportEach ?? 3
    return Effect.gen(function* () {
      const missed = yield* Ref.make(0)
      const followingAgain = Ref.getAndSet(missed, 0).pipe(
        Effect.flatMap(count => (count === 0 ? Effect.void : Effect.logWarning(`${options.resumed} after ${count} failed attempts`))),
      )
      const stillStopped = (count: number, cause: Cause.Cause<unknown>) => {
        const line = `${options.stopped} (attempt ${count}): ${detailOf(cause)}`
        return count <= reportEach
          ? Effect.logWarning(`${line}; it restarts`)
          : Effect.logError(`${line}. ${options.silent} until it comes back`).pipe(Effect.annotateLogs({ event: 'delegation.follow.stopped', attempt: count }))
      }
      yield* loop.pipe(
        Effect.tap(followingAgain),
        Effect.catchCause(cause =>
          // The server handing over is not a miss, even when a read failed as it closed: the stop goes on to the fiber,
          // so the loop ends here instead of repeating into the connections that server closed, and nothing claims it
          // restarts.
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Ref.updateAndGet(missed, count => count + 1).pipe(
                Effect.flatMap(count => (reports(count, reportEach) ? stillStopped(count, cause) : Effect.void)),
              ),
        ),
        Effect.repeat(Schedule.spaced(options.every)),
      )
    })
  }
