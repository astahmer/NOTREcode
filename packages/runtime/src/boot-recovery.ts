import type { RecoveryReport } from '@notrecode/runs/contracts'
import { Clock, Deferred, Duration, Effect, Exit, Option } from 'effect'

/**
 * Boot recovery that keeps watching. `runs.recover` reports the runs another process still leases, with the deadline
 * each lease lapses at; a boot that ran that pass once would leave a run whose owner died stranded until the next
 * restart. So one scoped fiber runs the pass, waits for the earliest reported deadline and asks again, under the same
 * kernel and the same invocation, until a pass reports no lease left to wait for.
 */

/**
 * The least time between two passes. A reported deadline that already passed (a clock that did not move, an owner that
 * released its lease as the pass read it) still gets one scan's distance, so the watcher can never spin on the journal.
 */
const leastRecheckMillis = 250

/**
 * Stranded runs one pass resumes at once. A pass rides each run to its end, and a turn handed over by a takeover runs
 * for minutes to hours: at 2, the 13:20 takeover (2026-12-17) left six of its eight turns unattended for 30 min, long
 * enough for their CLIs to be reaped. Most of these drives wait on a CLI, so the bound only keeps a crowded journal
 * from opening every drive at once.
 */
export const recoveryConcurrency = 16

/** The earliest deadline among the leases that kept a pass out of a run: when the next pass can take the first one. */
const nextDeadline = (report: RecoveryReport): Option.Option<number> =>
  report.leased.length === 0 ? Option.none() : Option.some(Math.min(...report.leased.map(lease => lease.until)))

/** Waits until `deadline` (epoch millis, as the lease wrote it) passes, never less than one scan's distance. */
const waitForDeadline = Effect.fn('recovery lease deadline')(function* (deadline: number) {
  const remaining = deadline - (yield* Clock.currentTimeMillis)
  yield* Effect.sleep(Duration.millis(remaining < leastRecheckMillis ? leastRecheckMillis : remaining))
})

/**
 * Holds boot recovery as one scoped fiber and hands back the report of its first pass, which is what `runtime.recovery`
 * waits for. Every later pass runs when the earliest lease deadline the previous one reported arrives; the fiber stops
 * once a pass reports no lease (nothing left to wait for) or when its scope closes. A pass that fails ends the watch
 * instead of retrying on every deadline: a journal recovery cannot read will not read better a lease later.
 */
export const bootRecovery = Effect.fn('recovery lease watch')(function* (options: {
  /** One `runs.recover` pass, at `recoveryConcurrency`. */
  readonly recover: Effect.Effect<RecoveryReport, unknown>
}) {
  const first = yield* Deferred.make<RecoveryReport, unknown>()
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      // The first pass's outcome reaches `runtime.recovery` as it is, failure included: nobody waits on a pass twice.
      const opened = yield* Effect.exit(options.recover)
      yield* Deferred.done(first, opened)
      if (Exit.isFailure(opened)) return
      let deadline = nextDeadline(opened.value)
      while (Option.isSome(deadline)) {
        yield* waitForDeadline(deadline.value)
        deadline = nextDeadline(yield* options.recover)
      }
    }).pipe(
      Effect.catchCause(cause => Effect.logWarning('rechecking the runs another process leases stopped; call runs.recover again or inspect runs.list', cause)),
    ),
  )

  return { first: Deferred.await(first) }
})
