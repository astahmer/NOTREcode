import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Deferred, Effect, FileSystem, Path, Queue, Ref, Schedule } from 'effect'
import { fleetEnroll, fleetHandover, fleetPlugin, fleetWorkers } from '../src/index.ts'
import { joinWorker } from '../src/worker-main.ts'
import { live } from './cluster.ts'
import { makeTestCoordinator } from '../src/testing.ts'

/**
 * A `notre serve` restart hands the web port to its successor, then drains for up to 15 minutes. The fleet port stayed
 * with the draining process (2026-12-19: pid 55277 held *:7350 and every worker while the live 13235 had none), so the
 * successor saw an empty fleet until the old one exited. The successor here boots while its predecessor still holds the
 * port and a worker, the way it does during probation; the handover frees both.
 *
 * Two real coordinators on one loopback port and a real daemon; 15 s bounds a hang, the reconnect schedule is 10 ms.
 */
const deadline = 15_000

describe('fleet coordinator handover', () => {
  it.live(
    'a draining coordinator gives its port and its worker to the successor already waiting on that port',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-coordinator-handover-' })
          const rejoinFile = path.join(root, 'data', 'fleet', 'rejoin-tokens.json')
          const timing = { leaseTtlMs: 10_000, heartbeatMs: 1_000, rejoinFile }
          const draining = yield* makeTestCoordinator(timing)
          const port = Number(draining.url.slice(draining.url.lastIndexOf(':') + 1))
          // Booted before the worker joins: the rejoin token it must honour is issued after it read the file.
          yield* makeTestCoordinator({ ...timing, port })
          const kernel = yield* makeKernel([fleetPlugin({ coordinator: draining })])
          const enrollment = yield* kernel.invoke(fleetEnroll, { workerId: 'w1' })
          const joins = yield* Ref.make(0)
          const joined = yield* Deferred.make<void>()
          const rejoined = yield* Deferred.make<void>()
          const statuses = yield* Queue.unbounded<string>()
          yield* Effect.forkScoped(
            joinWorker(
              { url: enrollment.url, token: enrollment.token, workerId: 'w1', home: path.join(root, 'worker') },
              {
                onJoined: Effect.gen(function* () {
                  const count = yield* Ref.updateAndGet(joins, count => count + 1)
                  if (count === 1) yield* Deferred.succeed(joined, undefined)
                  if (count === 2) yield* Deferred.succeed(rejoined, undefined)
                }),
                onStatus: line => Queue.offer(statuses, line).pipe(Effect.asVoid),
                reconnect: Schedule.spaced('10 millis'),
              },
            ),
          )
          yield* Deferred.await(joined).pipe(Effect.timeout('10 seconds'))

          const handed = yield* kernel.invoke(fleetHandover, { timeoutMs: 5_000 })
          assert.strictEqual(handed.workers, 1, 'the draining coordinator handed over the one worker it held')
          yield* Deferred.await(rejoined).pipe(Effect.timeout('10 seconds'))
          const lost = yield* Queue.take(statuses).pipe(Effect.timeout('10 seconds'))
          const back = yield* Queue.take(statuses).pipe(Effect.timeout('10 seconds'))
          assert.include(lost, 'lost the coordinator')
          assert.include(back, 'rejoined')
        }),
      ),
    deadline,
  )

  it.live(
    'back-to-back restarts: a successor handed over before it ever bound stops waiting, so the newest one gets the port and the worker',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-coordinator-handover-twice-' })
          const rejoinFile = path.join(root, 'data', 'fleet', 'rejoin-tokens.json')
          const timing = { leaseTtlMs: 10_000, heartbeatMs: 1_000, rejoinFile }
          const first = yield* makeTestCoordinator(timing)
          const port = Number(first.url.slice(first.url.lastIndexOf(':') + 1))
          // The 02:08 then 02:21 restarts of 2026-12-19: the second serve boots while the first still drains.
          const second = yield* makeTestCoordinator({ ...timing, port })
          const third = yield* makeTestCoordinator({ ...timing, port })
          const firstKernel = yield* makeKernel([fleetPlugin({ coordinator: first })])
          const secondKernel = yield* makeKernel([fleetPlugin({ coordinator: second })])
          const thirdKernel = yield* makeKernel([fleetPlugin({ coordinator: third })])
          const enrollment = yield* firstKernel.invoke(fleetEnroll, { workerId: 'w1' })
          const joins = yield* Queue.unbounded<void>()
          yield* Effect.forkScoped(
            joinWorker(
              { url: enrollment.url, token: enrollment.token, workerId: 'w1', home: path.join(root, 'worker') },
              { onJoined: Queue.offer(joins, undefined).pipe(Effect.asVoid), onStatus: () => Effect.void, reconnect: Schedule.spaced('10 millis') },
            ),
          )
          yield* Queue.take(joins).pipe(Effect.timeout('10 seconds'))

          const unbound = yield* secondKernel.invoke(fleetHandover, { timeoutMs: 5_000 })
          assert.strictEqual(unbound.workers, 0, 'the second serve never bound the port, so it held no worker')
          const handed = yield* firstKernel.invoke(fleetHandover, { timeoutMs: 5_000 })
          assert.strictEqual(handed.workers, 1)
          yield* Queue.take(joins).pipe(Effect.timeout('10 seconds'))
          const onThird = yield* thirdKernel.invoke(fleetWorkers, {})
          const onSecond = yield* secondKernel.invoke(fleetWorkers, {})
          assert.deepStrictEqual(
            onThird.map(worker => worker.id),
            ['w1'],
            'the newest serve holds the worker',
          )
          assert.deepStrictEqual(onSecond, [], 'the handed-over second serve took nothing back')
        }),
      ),
    deadline,
  )
})
