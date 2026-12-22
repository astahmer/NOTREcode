import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Path, Stream } from 'effect'
import { fleetExec } from '../src/contracts.ts'
import { live, startCluster } from './cluster.ts'

/**
 * A lease measures how long a worker has been silent, and only the coordinator can say so when it was listening. A laptop
 * that slept, or an event loop one long job held, wakes to a clock past every lease: the worker's heartbeats are still
 * unread in the socket, so the silence is the coordinator's own and no worker may lose its work over it.
 */

const leaseTtlMs = 1_200
/** A worker gets two heartbeats to be heard after a pause: a second, which a loaded machine's worker still meets. */
const heartbeatMs = 500

/** Holds this process's only thread for a lease and a half, as a suspended machine does: no timer runs and no frame is read. */
const pauseCoordinator = Effect.sync(() => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, leaseTtlMs * 1.5))

/** Says it started, then ends once `path` exists. */
const untilFile = (path: string) => ['-c', 'echo started; until [ -e "$0" ]; do sleep 0.01; done; echo done', path]

describe('a coordinator that was paused', () => {
  // 15 s: a loopback cluster and one short child process, plus a pause of a lease and a half (1.8 s).
  it.live(
    'keeps the work a worker is running, instead of taking its own pause for the worker’s silence',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const go = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-coordinator-pause-' }), 'go')
          const cluster = yield* startCluster({ workers: 1, leaseTtlMs, heartbeatMs })
          const [worker] = yield* cluster.coordinator.liveWorkers
          if (worker === undefined) return assert.fail('the cluster has no worker')
          const started = yield* Deferred.make<void>()
          const running = yield* Effect.forkScoped(
            cluster.kernel.stream(fleetExec, { workerId: worker.id, binary: 'sh', args: untilFile(go), timeoutMs: 60_000 }).pipe(
              Stream.tap(event => (event._tag === 'Stdout' ? Deferred.succeed(started, undefined) : Effect.void)),
              Stream.runCollect,
            ),
          )
          yield* Deferred.await(started).pipe(Effect.timeout('10 seconds'))

          yield* pauseCoordinator
          yield* fs.writeFileString(go, '')

          const events = yield* Fiber.join(running).pipe(Effect.timeout('10 seconds'))
          assert.include(events.map(event => (event._tag === 'Stdout' ? event.text : '')).join(''), 'done')
          assert.deepStrictEqual(
            (yield* cluster.coordinator.liveWorkers).map(each => each.id),
            [worker.id],
          )
        }),
      ),
    15_000,
  )

  // 15 s: as above.
  it.live(
    'gives work to a worker it has not heard since before the pause',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1, leaseTtlMs, heartbeatMs })
          const [worker] = yield* cluster.coordinator.liveWorkers
          if (worker === undefined) return assert.fail('the cluster has no worker')

          yield* pauseCoordinator
          const events = yield* cluster.kernel
            .stream(fleetExec, { workerId: worker.id, binary: process.execPath, args: ['-e', "console.log('ran')"], timeoutMs: 60_000 })
            .pipe(Stream.runCollect, Effect.timeout('10 seconds'))
          assert.include(events.map(event => (event._tag === 'Stdout' ? event.text : '')).join(''), 'ran')
        }),
      ),
    15_000,
  )
})
