import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Ref } from 'effect'
import { runShardQueue, type QueueAttemptOutcome, type QueueTask } from '../queue.ts'

const done = (value: string): QueueAttemptOutcome<string> => ({ _tag: 'done', value })
const retry = (message: string): QueueAttemptOutcome<string> => ({ _tag: 'retry', message })
const busy = (): QueueAttemptOutcome<string> => ({ _tag: 'busy' })
const task = (index: number, total = 4, label = 'system'): QueueTask => ({ label, shard: { index, total } })

describe('the shard work queue', () => {
  it(
    'pulls from one shared queue as a worker slot frees up, instead of binding shards to workers',
    () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const started = yield* Ref.make<Array<string>>([])
            const releaseFirst = yield* Deferred.make<void>()
            const thirdOnB = yield* Deferred.make<void>()
            const fiber = yield* Effect.forkScoped(
              runShardQueue({
                workers: [
                  { workerId: 'a', slots: 1 },
                  { workerId: 'b', slots: 1 },
                ],
                tasks: [task(1), task(2), task(3), task(4)],
                busyBackoffMs: 1,
                attempt: ({ task, workerId }) =>
                  Effect.gen(function* () {
                    yield* Ref.update(started, list => [...list, `${String(task.shard.index)}@${workerId}`])
                    if (task.shard.index === 1) yield* Deferred.await(releaseFirst)
                    if (task.shard.index === 3 && workerId === 'b') yield* Deferred.succeed(thirdOnB, undefined)

                    return done(`${String(task.shard.index)}@${workerId}`)
                  }),
              }),
            )
            // While shard 1 holds a's only slot, b must keep pulling from the queue (shards 2, 3, 4).
            yield* Deferred.await(thirdOnB)
            const before = yield* Ref.get(started)
            assert.include(before, '1@a')
            assert.include(before, '3@b')
            yield* Deferred.succeed(releaseFirst, undefined)
            const joined = yield* Fiber.join(fiber)
            assert.equal(joined.runs.length, 4)
            assert.equal(joined.missing.length, 0)
          }),
        ),
      ),
    10_000,
  )

  it(
    'gives a busy worker fewer shards and does not spend the shard retry on it',
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const m1Attempts = yield* Ref.make(0)
          const result = yield* runShardQueue({
            workers: [
              { workerId: 'm1', slots: 2 },
              { workerId: 'emi', slots: 2 },
            ],
            tasks: [task(1, 4), task(2, 4), task(3, 4), task(4, 4)],
            busyBackoffMs: 10_000,
            attempt: ({ task, workerId }) =>
              Effect.gen(function* () {
                if (workerId === 'm1') {
                  yield* Ref.update(m1Attempts, count => count + 1)

                  return busy()
                }

                return done(`${String(task.shard.index)}@emi`)
              }),
          })
          assert.equal(result.runs.length, 4)
          assert.equal(result.missing.length, 0)
          assert.isTrue(result.runs.every(run => run.workerId === 'emi'))
          assert.isAtMost(yield* Ref.get(m1Attempts), 2)
        }),
      ),
    10_000,
  )

  it(
    'retries a wall or host failure once on another worker, keeping the first worker off the retry',
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const attempted: Array<string> = []
          const result = yield* runShardQueue({
            workers: [
              { workerId: 'a', slots: 1 },
              { workerId: 'b', slots: 1 },
            ],
            tasks: [task(1, 2), task(2, 2)],
            busyBackoffMs: 1,
            attempt: ({ task, workerId, attempt }) =>
              Effect.sync(() => {
                if (task.shard.index === 1) {
                  attempted.push(`${String(task.shard.index)}@${workerId}#${String(attempt)}`)
                  if (workerId === 'a') return retry('wall or host failure')

                  return done('moved')
                }

                return done('ok')
              }),
          })
          // The retry of shard 1 runs on b, never a second time on a.
          assert.deepEqual(attempted, ['1@a#1', '1@b#2'])
          const moved = result.runs.find(run => run.task.shard.index === 1)
          assert.equal(moved?.workerId, 'b')
          assert.equal(moved?.movedFrom, 'a')
          assert.equal(moved?.attempt, 2)
          assert.equal(result.missing.length, 0)
        }),
      ),
    10_000,
  )

  it(
    'reports a shard missing after the second wall or host failure, not a third attempt',
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const attempted: Array<string> = []
          const result = yield* runShardQueue({
            workers: [
              { workerId: 'a', slots: 1 },
              { workerId: 'b', slots: 1 },
            ],
            tasks: [task(1, 1)],
            busyBackoffMs: 1,
            attempt: ({ workerId, attempt }) =>
              Effect.sync(() => {
                attempted.push(`${workerId}#${String(attempt)}`)

                return retry('timed out twice')
              }),
          })
          assert.equal(attempted.length, 2)
          assert.notEqual(attempted[0]?.split('#')[0], attempted[1]?.split('#')[0])
          assert.equal(result.runs.length, 0)
          assert.equal(result.missing.length, 1)
          assert.equal(result.missing[0]?.attempts, 2)
          assert.include(result.missing[0]?.message ?? '', 'timed out twice')
        }),
      ),
    10_000,
  )

  it(
    'does not start a shard on a worker the caller paused, and completes on the others',
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const m1Attempts = yield* Ref.make(0)
          const result = yield* runShardQueue({
            workers: [
              { workerId: 'm1', slots: 2 },
              { workerId: 'emi', slots: 1 },
            ],
            tasks: [task(1, 3), task(2, 3), task(3, 3)],
            busyBackoffMs: 1,
            unavailable: workerId => Effect.succeed(workerId === 'm1'),
            attempt: ({ task, workerId }) =>
              Effect.gen(function* () {
                if (workerId === 'm1') yield* Ref.update(m1Attempts, count => count + 1)

                return done(`${String(task.shard.index)}@${workerId}`)
              }),
          })
          assert.equal(result.runs.length, 3)
          assert.equal(result.missing.length, 0)
          assert.isTrue(result.runs.every(run => run.workerId === 'emi'))
          assert.equal(yield* Ref.get(m1Attempts), 0)
        }),
      ),
    10_000,
  )

  it(
    "doubles a busy worker's cooldown on each busy answer in a row, so a host a gate holds is not re-probed every backoff",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const at: Array<number> = []
          const result = yield* runShardQueue({
            workers: [{ workerId: 'm1', slots: 1 }],
            tasks: [task(1, 1)],
            busyBackoffMs: 20,
            attempt: () =>
              Effect.sync(() => {
                at.push(performance.now())

                return at.length <= 4 ? busy() : done('1@m1')
              }),
          })
          assert.equal(result.runs.length, 1)
          const gaps = at.slice(1).map((time, index) => time - (at[index] ?? time))
          assert.isAtLeast(gaps[1] ?? 0, 38)
          assert.isAtLeast(gaps[2] ?? 0, 78)
          assert.isAtLeast(gaps[3] ?? 0, 158)
        }),
      ),
    10_000,
  )
})
