import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import type { Leftover, Outcome } from '@notrecode/leftovers/contracts'
import { Clock, Effect } from 'effect'
import { runsCancel, runsList } from './contracts.ts'

const dayMillis = 86_400_000

/** A run parked on a decision or a wait made no progress since its last update: that is all the age test reads. */
const parkedStates = ['waitingApproval', 'waiting', 'paused'] as const

type Criteria = { readonly olderThanDays: number; readonly project: string | null; readonly thread?: string | null | undefined }

/**
 * The runs side of the leftovers seam: a run parked in a decision or a wait longer than the grace period is a cancel
 * candidate. The project criterion is not applied (a run names its thread, not a project), so a `project` narrows the
 * workspace and process kinds only. Asked for one thread, its parked runs are listed at any age.
 */
const scan = (criteria: Criteria) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - criteria.olderThanDays * dayMillis
    const only = criteria.thread ?? null
    const runs = yield* kernel.invoke(runsList, { states: [...parkedStates], limit: 1000, ...(only === null ? {} : { threadId: only }) })

    return runs
      .filter(run => only !== null || run.updatedAt <= cutoff)
      .map((run): Leftover => ({
        id: `run:${run.runId}`,
        kind: 'run',
        title: `${run.kind} run ${run.runId}`,
        detail: `parked (${run.state}) since ${new Date(run.updatedAt).toISOString()}; removing cancels it`,
        since: run.updatedAt,
        removable: true,
        blocker: null,
        owner: { thread: run.threadId, by: null, test: false, pid: null, since: run.createdAt },
        ownerGone: false,
      }))
  }).pipe(Effect.withSpan('leftovers scan runs'), Effect.mapError(leftoverFailure))

const reap = (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const fresh = yield* scan(input)
    const byId = new Map(fresh.map(item => [item.id, item]))
    return yield* Effect.forEach(
      input.ids,
      (id): Effect.Effect<Outcome> => {
        const item = byId.get(id)
        if (item === undefined || !item.removable) return Effect.succeed({ id, removed: false, message: 'Not a current leftover: run leftovers.list again.' })
        return kernel
          .invoke(runsCancel, {
            runId: id.slice('run:'.length),
            reason:
              (input.thread ?? null) === null
                ? `leftovers.remove: parked for more than ${input.olderThanDays} days`
                : 'leftovers.remove: its thread was cleaned up',
          })
          .pipe(
            Effect.map((): Outcome => ({ id, removed: true, message: 'Cancelled.' })),
            Effect.catch((error): Effect.Effect<Outcome> =>
              Effect.succeed({ id, removed: false, message: `Cancelling the run failed: ${leftoverFailure(error).message}` }),
            ),
          )
      },
      { concurrency: 2 },
    )
  }).pipe(Effect.withSpan('leftovers reap runs'), Effect.mapError(leftoverFailure))

/** Contributed by the runs plugin under kind `run`, only when the leftovers plugin is loaded too. */
export const runLeftovers = [
  whenLoaded(contribute(leftoversScan).impl({ name: 'runs', match: { keys: ['run'] }, run: scan })),
  whenLoaded(contribute(leftoversReap).impl({ name: 'runs', match: { keys: ['run'] }, run: reap })),
]
