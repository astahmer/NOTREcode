import { Cause, Clock, Duration, Effect, Queue, Ref } from 'effect'
import type { Shard } from './shards.ts'

/** One worker and the number of runs its host accepts at once. */
export interface QueueWorker {
  readonly workerId: string
  readonly slots: number
}

/** One unit of work: a shard of a labeled run (the test project, or a single typecheck/preflight job). */
export interface QueueTask {
  readonly label: string
  readonly shard: Shard
}

export type QueueAttemptOutcome<T> =
  | { readonly _tag: 'done'; readonly value: T }
  | { readonly _tag: 'retry'; readonly message: string; readonly value?: T }
  | { readonly _tag: 'busy' }

interface QueueCompleted<T> {
  readonly task: QueueTask
  readonly workerId: string
  readonly value: T
  readonly attempt: number
  readonly movedFrom?: string | undefined
}

interface QueueMissing {
  readonly task: QueueTask
  readonly workerId: string
  readonly message: string
  readonly attempts: number
}

export interface QueueResult<T> {
  readonly runs: ReadonlyArray<QueueCompleted<T>>
  readonly missing: ReadonlyArray<QueueMissing>
  /** The backoff through which every worker stayed busy: no slot was free to try. */
  readonly busyThroughout?: boolean | undefined
}

interface Pending {
  readonly task: QueueTask
  readonly retries: number
  readonly avoid?: string | undefined
  readonly movedFrom?: string | undefined
}

interface Completion<T> {
  readonly item: Pending
  readonly workerId: string
  readonly outcome: QueueAttemptOutcome<T>
}

const maxBusyDoublings = 4

/**
 * Drains a shard work queue over the workers' slots. Shards are not bound to a worker up front: whatever slot frees up
 * pulls the next shard. A wall or host failure (`retry`) gets one more attempt, on another worker when one exists; a
 * busy worker (no free slot on its host) is left cooling, twice as long for each busy answer in a row, and the shard goes back to the queue without spending its
 * retry. `unavailable` lets the caller pause a worker (the baseline yields a host while the lander holds its lane).
 *
 * A fleet that stays busy through one whole backoff is given up on, not waited out forever: every task comes back in
 * `missing` with `busyThroughout`, so the caller can run the run here or refuse with a reason instead of hanging.
 */
export const runShardQueue = <T>(input: {
  readonly workers: ReadonlyArray<QueueWorker>
  readonly tasks: ReadonlyArray<QueueTask>
  readonly attempt: (input: { readonly task: QueueTask; readonly workerId: string; readonly attempt: number }) => Effect.Effect<QueueAttemptOutcome<T>, never>
  readonly busyBackoffMs?: number | undefined
  readonly unavailable?: ((workerId: string) => Effect.Effect<boolean, never>) | undefined
  /** How long, on the wall clock from the first busy answer, every worker may stay busy before the queue gives up; never by default. */
  readonly busyGiveUpMs?: number | undefined
}): Effect.Effect<QueueResult<T>, never> =>
  Effect.scoped(
    Effect.gen(function* () {
      const workers = input.workers
      const backoff = input.busyBackoffMs ?? 15_000
      const giveUpAfter = input.busyGiveUpMs ?? Number.POSITIVE_INFINITY
      const pendingRef = yield* Ref.make<Array<Pending>>(input.tasks.map(task => ({ task, retries: 0 })))
      const activeRef = yield* Ref.make<Map<string, number>>(new Map(workers.map(worker => [worker.workerId, 0])))
      const coolingRef = yield* Ref.make<Map<string, number>>(new Map())
      // Every busy answer costs the host a fresh run directory before worker.sh can refuse, so a host a landing gate holds
      // for minutes is probed less often each time (2026-12-20: eight idle runs re-probing m1 every 15 s took about half
      // its cores from the gate's typecheck and lint).
      const busyStreakRef = yield* Ref.make<Map<string, number>>(new Map())
      const resultsRef = yield* Ref.make<Array<QueueCompleted<T>>>([])
      const missingRef = yield* Ref.make<Array<QueueMissing>>([])
      const completions = yield* Queue.unbounded<Completion<T>>()

      const dispatch = Effect.gen(function* () {
        while (true) {
          const now = yield* Clock.currentTimeMillis
          const pending = yield* Ref.get(pendingRef)
          const active = yield* Ref.get(activeRef)
          const cooling = yield* Ref.get(coolingRef)
          let picked: { readonly item: Pending; readonly workerId: string } | undefined
          for (const item of pending) {
            const free = workers
              .filter(worker => (active.get(worker.workerId) ?? 0) < worker.slots && (cooling.get(worker.workerId) ?? 0) <= now)
              .sort((left, right) => (active.get(left.workerId) ?? 0) / left.slots - (active.get(right.workerId) ?? 0) / right.slots)
            let candidates = free.filter(worker => worker.workerId !== item.avoid)
            if (candidates.length === 0 && workers.length === 1) candidates = free
            if (candidates.length === 0) continue
            let blocked = false
            for (const worker of candidates) {
              if (input.unavailable !== undefined && (yield* input.unavailable(worker.workerId))) {
                yield* Ref.update(coolingRef, map => new Map([...map, [worker.workerId, now + backoff]]))
                blocked = true
                continue
              }
              picked = { item, workerId: worker.workerId }
              break
            }
            if (picked !== undefined) break
            if (blocked) continue
          }
          if (picked === undefined) return
          // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot of the narrowed selection for the forked attempt
          const selected = picked
          yield* Ref.update(pendingRef, list => list.filter(entry => entry !== selected.item))
          yield* Ref.update(activeRef, map => new Map([...map, [selected.workerId, (map.get(selected.workerId) ?? 0) + 1]]))
          yield* Effect.forkScoped(
            Effect.gen(function* () {
              const outcome = yield* input
                .attempt({ task: selected.item.task, workerId: selected.workerId, attempt: selected.item.retries + 1 })
                .pipe(Effect.catchCause(cause => Effect.succeed<QueueAttemptOutcome<T>>({ _tag: 'retry', message: Cause.pretty(cause) })))
              yield* Queue.offer(completions, { item: selected.item, workerId: selected.workerId, outcome })
            }).pipe(Effect.ensuring(Effect.void)),
          )
        }
      })

      const totalActive = (active: Map<string, number>) => [...active.values()].reduce((sum, count) => sum + count, 0)
      /** The first instant this fleet said no slot was free, forgotten again by any dispatch that started a shard. */
      const busySinceRef = yield* Ref.make<number | undefined>(undefined)
      while (true) {
        const beforeDispatch = yield* Ref.get(activeRef)
        yield* dispatch
        const pending = yield* Ref.get(pendingRef)
        const active = yield* Ref.get(activeRef)
        const activeCount = totalActive(active)
        const now = yield* Clock.currentTimeMillis
        if (pending.length === 0 && activeCount === 0) break
        if (activeCount > 0) {
          const completion = yield* Queue.take(completions)
          const { item, workerId, outcome } = completion
          yield* Ref.update(activeRef, map => new Map([...map, [workerId, Math.max(0, (map.get(workerId) ?? 0) - 1)]]))
          if (outcome._tag !== 'busy') yield* Ref.update(busyStreakRef, map => new Map([...map, [workerId, 0]]))
          if (outcome._tag === 'done') {
            yield* Ref.update(resultsRef, runs => [
              ...runs,
              {
                task: item.task,
                workerId,
                value: outcome.value,
                attempt: item.retries + 1,
                movedFrom: item.movedFrom,
              },
            ])
          } else if (outcome._tag === 'busy') {
            const busyAt = yield* Clock.currentTimeMillis
            // A busy answer is the fleet saying it has no room: this is where the give-up stretch starts, on the wall
            // clock. Only a later dispatch that starts a shard clears it, so a task bouncing back is never mistaken for room.
            if ((yield* Ref.get(busySinceRef)) === undefined) yield* Ref.set(busySinceRef, busyAt)
            const streak = Math.min(((yield* Ref.get(busyStreakRef)).get(workerId) ?? 0) + 1, maxBusyDoublings + 1)
            yield* Ref.update(busyStreakRef, map => new Map([...map, [workerId, streak]]))
            yield* Ref.update(coolingRef, map => new Map([...map, [workerId, busyAt + backoff * 2 ** (streak - 1)]]))
            yield* Ref.update(pendingRef, list => [...list, item])
          } else if (item.retries === 0) {
            yield* Ref.update(pendingRef, list => [...list, { task: item.task, retries: 1, avoid: workerId, movedFrom: workerId }])
          } else {
            yield* Ref.update(missingRef, missing => [...missing, { task: item.task, workerId, message: outcome.message, attempts: 2 }])
          }
        } else {
          if (totalActive(active) > totalActive(beforeDispatch)) yield* Ref.set(busySinceRef, undefined)
          const busySince = yield* Ref.get(busySinceRef)
          // Every slot is busy, and has been since `busySince`: past the give-up stretch, stop asking.
          if (busySince !== undefined && now - busySince >= giveUpAfter) {
            yield* Ref.update(missingRef, missing => [
              ...missing,
              ...pending.map(item => ({
                task: item.task,
                workerId: 'none',
                message: 'every host stayed held by a landing gate or another run: no free slot, not a test failure',
                attempts: 0,
              })),
            ])
            yield* Ref.set(pendingRef, [])
            break
          }
          const cooling = yield* Ref.get(coolingRef)
          const wake = Math.min(...workers.map(worker => cooling.get(worker.workerId) ?? now))
          yield* Effect.sleep(Duration.millis(Math.max(1, wake - now)))
        }
      }
      const runs = yield* Ref.get(resultsRef)
      const missing = yield* Ref.get(missingRef)

      return { runs, missing, busyThroughout: missing.length > 0 && missing.every(entry => entry.workerId === 'none') }
    }),
  )
