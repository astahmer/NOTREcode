import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Deferred, Effect, Exit, FileSystem, Schedule, Scope } from 'effect'
import { fleetEnroll, fleetWorkers } from '../src/index.ts'
import { runWorker } from '../src/worker.ts'
import { live } from './cluster.ts'
import { hostedTestFleetPlugin } from '../src/testing.ts'

/** The successor waits for its predecessor's port, then a worker joins: the budget only bounds a hung run. */
const deadline = 30_000

const portOf = (url: string) => Number(url.slice(url.lastIndexOf(':') + 1))

describe('a hosted coordinator whose pinned port another server still holds', () => {
  it.live(
    'boots, then serves the port once the predecessor lets it go',
    () =>
      live(
        Effect.gen(function* () {
          // Two kernels stand for two `notre serve` processes: the predecessor holds the port the successor is pinned to.
          const timing = { leaseTtlMs: 10_000, heartbeatMs: 1_000 }
          const predecessorScope = yield* Scope.make()
          const predecessor = yield* makeKernel([hostedTestFleetPlugin({ ...timing, listen: { host: '127.0.0.1', port: 0 } })]).pipe(
            Scope.provide(predecessorScope),
          )
          const port = portOf((yield* predecessor.invoke(fleetEnroll, {})).url)

          const successor = yield* makeKernel([hostedTestFleetPlugin({ ...timing, listen: { host: '127.0.0.1', port } })])
          const enrollment = yield* successor.invoke(fleetEnroll, {})
          assert.strictEqual(portOf(enrollment.url), port, 'the successor names another port than the one it is pinned to')

          yield* Scope.close(predecessorScope, Exit.void)

          const fs = yield* FileSystem.FileSystem
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-port-handover-worker-' })
          const joined = yield* Deferred.make<void>()
          yield* Effect.forkScoped(
            // Dials until the successor's rebind took the port, as `notre worker join` does after a lost coordinator.
            Effect.scoped(
              runWorker({
                url: enrollment.url,
                token: enrollment.token,
                workerId: 'handover-1',
                homeDirectory: home,
                onJoined: Deferred.succeed(joined, undefined),
              }),
            ).pipe(Effect.retry({ schedule: Schedule.spaced('100 millis') })),
          )
          yield* Deferred.await(joined)
          assert.deepStrictEqual(
            (yield* successor.invoke(fleetWorkers, {})).map(worker => worker.id),
            ['handover-1'],
          )
        }),
      ),
    deadline,
  )
})
