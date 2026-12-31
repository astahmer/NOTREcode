import { contribute } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import type { Leftover, Outcome } from '@notrecode/leftovers/contracts'
import { Clock, Effect } from 'effect'
import type { Coordinator } from './coordinator.ts'

const dayMillis = 86_400_000

/** `<kind>:<workerId>/<snapshotId>`: the worker that holds the directory, and the snapshot it was materialized from. */
const idPrefix = 'worker-run:'

type Criteria = { readonly olderThanDays: number; readonly project: string | null; readonly thread?: string | null | undefined }

/**
 * The fleet's side of the leftovers seam: a run directory a worker reported holding with nothing running in it. A
 * `tests.run` releases its snapshot when the shards end, so a directory that stays idle is what a lost coordinator or a
 * `Release` that never arrived left behind. Only live workers are listed: nobody here can delete a directory on a
 * disconnected machine, and its next start prunes it. A running shard or command is never listed.
 */
const scan = (coordinator: Coordinator) => (criteria: Criteria) =>
  Effect.gen(function* () {
    // A run directory names no thread, so a thread's own list has none.
    if ((criteria.thread ?? null) !== null) return []
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - criteria.olderThanDays * dayMillis
    const workers = yield* coordinator.liveWorkers

    return workers.flatMap((worker): ReadonlyArray<Leftover> =>
      worker.runs
        .filter(run => !run.active && run.mtimeMs <= cutoff)
        .map(run => ({
          id: `${idPrefix}${worker.id}/${run.snapshotId}`,
          kind: 'worker-run',
          title: `run folder ${run.snapshotId} on ${worker.id}`,
          detail: 'no shard or command runs in it; removing asks the worker to delete it, and pictures the run made stay on the worker',
          since: run.mtimeMs,
          removable: true,
          blocker: null,
          owner: { thread: null, by: null, test: false, pid: null, since: run.mtimeMs },
          ownerGone: true,
        })),
    )
  }).pipe(Effect.withSpan('leftovers scan worker runs'), Effect.mapError(leftoverFailure))

/**
 * Re-scans with the same criteria and asks the worker to delete what a fresh scan still lists: `releaseSnapshot` is the
 * frame `tests.run` sends when its shards end, so the worker deletes the directory through the same path. That frame is
 * a request, not a receipt: a worker started with `--keep-run-directories` keeps the directory on purpose, so the send
 * landing proves nothing about the files. Nothing here can observe a deletion, so the outcome says what happened — the
 * cleanup was requested — and an id a fresh scan no longer lists reaches no worker at all.
 */
const reap = (coordinator: Coordinator) => (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
  Effect.gen(function* () {
    const fresh = yield* scan(coordinator)(input)
    const byId = new Map(fresh.map(item => [item.id, item]))
    return yield* Effect.forEach(
      input.ids,
      (id): Effect.Effect<Outcome> => {
        const item = byId.get(id)
        if (item === undefined || !item.removable) return Effect.succeed({ id, removed: false, message: 'Not a current leftover: run leftovers.list again.' })
        const key = id.slice(idPrefix.length)
        const slash = key.indexOf('/')
        const workerId = key.slice(0, slash)
        const snapshotId = key.slice(slash + 1)
        return Effect.map(coordinator.releaseSnapshot(workerId, snapshotId, { keepPictures: true }), (): Outcome => ({
          id,
          removed: false,
          message: `Clean-up requested on ${workerId} for run folder ${snapshotId}: the worker has not confirmed deletion.`,
        }))
      },
      { concurrency: 2 },
    )
  }).pipe(Effect.withSpan('leftovers reap worker runs'), Effect.mapError(leftoverFailure))

/** Contributed by the fleet plugin under kind `worker-run`, only when the leftovers plugin is loaded too. */
export const workerRunLeftovers = (coordinator: Coordinator) => [
  whenLoaded(contribute(leftoversScan).impl({ name: 'fleet', match: { keys: ['worker-run'] }, run: scan(coordinator) })),
  whenLoaded(contribute(leftoversReap).impl({ name: 'fleet', match: { keys: ['worker-run'] }, run: reap(coordinator) })),
]
