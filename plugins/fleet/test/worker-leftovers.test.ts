import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { leftoversPlugin } from '@notrecode/leftovers'
import { leftoversList, leftoversRemove } from '@notrecode/leftovers/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Effect, FileSystem, Layer, Option, Path, PubSub } from 'effect'
import { type Coordinator, type WorkerInfo } from '../src/coordinator.ts'
import { fleetEnroll, fleetPlugin } from '../src/index.ts'
import { takeSnapshot } from '../src/snapshot.ts'
import { runWorker } from '../src/worker.ts'
import { live } from './cluster.ts'
import { makeTestCoordinator } from '../src/testing.ts'

/**
 * A run's materialized snapshot is meant to go when the run ends: `tests.run` sends a `Release`, and the worker deletes
 * the directory. A coordinator that is lost, or a `Release` that never arrives, leaves that directory on the worker with
 * nothing running in it — invisible to an installation-wide leftovers scan, which only ever looks at this machine. The
 * worker reports what it holds on every cache pass, so the fleet can list those directories as `worker-run` leftovers and
 * ask the worker to delete one; its own next report confirms.
 */

/** The gc tick this test configures: short enough that a report lands inside one operation. Not a wait. */
const gcIntervalMs = 20

/** A fixed reading with room to spare: this test is about a leftover directory, not about how much disk this machine has. */
const roomy = Effect.succeed(Option.some({ freeDiskBytes: 64 * 1024 ** 3, freeMemoryBytes: 8 * 1024 ** 3, sampledAtMs: 0 }))

/** The runs one live worker reported holding: what the scan reads, so a wait is on the worker's own word. */
const reportedRuns = (worker: WorkerInfo) => worker.runs.map(run => [run.snapshotId, run.active] as const)

/**
 * Waits for the cache reports the coordinator publishes until `done` holds over the workers it lists. A report is the
 * signal (no sleep, no poll): the worker's cache pass sends one per gc tick while the session is up.
 */
const awaitCacheReports = (coordinator: Coordinator, done: (workers: ReadonlyArray<WorkerInfo>) => boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      const events = yield* PubSub.subscribe(coordinator.events)
      const settled = Effect.gen(function* () {
        let workers = yield* coordinator.liveWorkers
        while (!done(workers)) {
          const event = yield* PubSub.take(events)
          if (event._tag === 'CacheReported') workers = yield* coordinator.liveWorkers
        }

        return workers
      })
      return yield* Effect.timeout(settled, '10 seconds')
    }),
  )

/** Waits for the next cache report the coordinator publishes: one report is the worker's own word, never a sleep. */
const awaitNextCacheReport = (coordinator: Coordinator) =>
  Effect.scoped(
    Effect.gen(function* () {
      const events = yield* PubSub.subscribe(coordinator.events)
      const settled = Effect.gen(function* () {
        while (true) {
          const event = yield* PubSub.take(events)
          if (event._tag === 'CacheReported') return yield* coordinator.liveWorkers
        }
      })
      return yield* Effect.timeout(settled, '10 seconds')
    }),
  )

/** A workspace holding one test file, so the shard that runs here has something to run and its directory to stay in. */
const makeWorkspaceRoot = Effect.fn('worker leftovers fixture')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worker-leftovers-' })
  yield* fs.makeDirectory(path.join(root, 'tests'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'tests', 'one.test.mjs'), "console.log('ok one')\n")

  return root
})

describe('leftovers kind worker-run', () => {
  // 15 s: a real worker over a loopback socket, one real shard, and at least two gc reports, as the cache gc test pays.
  it.live(
    "a worker's idle run directory is a leftover and removing it releases it",
    () =>
      live(
        Effect.gen(function* () {
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
          const setup = yield* Layer.build(Layer.merge(Workspace.layer('/worker-leftovers-installation'), ShellJobs.layer))
          const kernel = yield* makeKernel([toolsCorePlugin(), leftoversPlugin({ kinds: ['worker-run'] }), fleetPlugin({ coordinator })]).pipe(
            Effect.provide(setup),
          )
          const enrollment = yield* kernel.invoke(fleetEnroll, {})
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const homes = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worker-leftovers-worker-' })
          const home = path.join(homes, 'worker-1')
          yield* Effect.forkScoped(
            Effect.scoped(
              runWorker({
                url: enrollment.url,
                token: enrollment.token,
                workerId: 'worker-1',
                homeDirectory: home,
                slots: 1,
                cache: { gcIntervalMs },
                probe: roomy,
              }),
            ),
          )
          yield* coordinator.awaitWorkers(1)

          const root = yield* makeWorkspaceRoot()
          const snapshot = yield* takeSnapshot(root)
          // The coordinator that planned this run is gone from here on: no `Release` follows the shard.
          yield* coordinator.syncSnapshot('worker-1', snapshot)
          const results = yield* coordinator.runShard({ workerId: 'worker-1', snapshotId: snapshot.id, shard: 0, attempt: 0, files: ['tests/one.test.mjs'] })
          assert.deepStrictEqual(
            results.map(result => result.exitCode),
            [0],
          )
          const runDirectory = path.join(home, 'runs', snapshot.id)
          assert.isTrue(yield* fs.exists(runDirectory))
          // A screenshot the run left there: nobody has looked at it, so it outlives the directory.
          yield* fs.makeDirectory(path.join(runDirectory, 'shots'), { recursive: true })
          yield* fs.writeFileString(path.join(runDirectory, 'shots', 'after.png'), 'drawn here')

          // The worker's own report is what lists it, and only once nothing runs in it: idle is the leftover.
          const workers = yield* awaitCacheReports(coordinator, live =>
            live.some(worker => reportedRuns(worker).some(([id, active]) => id === snapshot.id && !active)),
          )
          const idle = workers.find(worker => worker.id === 'worker-1')
          assert.deepStrictEqual(idle === undefined ? [] : reportedRuns(idle), [[snapshot.id, false]])

          const id = `worker-run:worker-1/${snapshot.id}`
          const listed = yield* kernel.invoke(leftoversList, { kinds: ['worker-run'], olderThanDays: 0 })
          assert.deepStrictEqual(
            listed.kinds.map(report => [report.kind, report.state, report.count]),
            [['worker-run', 'ok', 1]],
          )
          assert.deepStrictEqual(
            listed.items.map(item => [item.id, item.kind, item.title, item.removable, item.blocker]),
            [[id, 'worker-run', `run folder ${snapshot.id} on worker-1`, true, null]],
          )

          const removed = yield* kernel.invoke(leftoversRemove, { ids: [id], olderThanDays: 0, confirm: true })
          // Removal asks the worker; only its next report is proof, so the send itself never claims the directory is gone.
          assert.deepStrictEqual(removed.outcomes, [
            { id, removed: false, message: `Clean-up requested on worker-1 for run folder ${snapshot.id}: the worker has not confirmed deletion.` },
          ])

          // Removal asks the worker; its next report is the proof that the directory is gone.
          const after = yield* awaitCacheReports(coordinator, live =>
            live.every(worker => reportedRuns(worker).every(([snapshotId]) => snapshotId !== snapshot.id)),
          )
          assert.deepStrictEqual(
            after.map(worker => worker.runs.length),
            [0],
          )
          assert.isFalse(yield* fs.exists(runDirectory))
          assert.strictEqual(yield* fs.readFileString(path.join(home, 'kept-pictures', 'runs', snapshot.id, 'shots', 'after.png')), 'drawn here')
          assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['worker-run'], olderThanDays: 0 })).items, [])
        }),
      ),
    15_000,
  )

  /**
   * `releaseSnapshot` is a frame, not a receipt: a worker started with `--keep-run-directories` keeps the directory on
   * purpose, so the send lands and the deletion never happens. The reap may only report what it knows — that it asked —
   * and an id the fresh scan no longer lists must reach no worker at all.
   */
  // 15 s: the same real worker and real shard as the test above, plus one more cache report after the request.
  it.live(
    'a retained worker directory is not reported removed',
    () =>
      live(
        Effect.gen(function* () {
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
          const setup = yield* Layer.build(Layer.merge(Workspace.layer('/worker-leftovers-retained-installation'), ShellJobs.layer))
          const kernel = yield* makeKernel([toolsCorePlugin(), leftoversPlugin({ kinds: ['worker-run'] }), fleetPlugin({ coordinator })]).pipe(
            Effect.provide(setup),
          )
          const enrollment = yield* kernel.invoke(fleetEnroll, {})
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const homes = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worker-leftovers-retained-' })
          const home = path.join(homes, 'worker-1')
          // Every `Release` the worker receives lands here, so "no frame was sent" is observed, not inferred.
          const released: Array<string> = []
          yield* Effect.forkScoped(
            Effect.scoped(
              runWorker({
                url: enrollment.url,
                token: enrollment.token,
                workerId: 'worker-1',
                homeDirectory: home,
                slots: 1,
                cache: { gcIntervalMs },
                probe: roomy,
                keepRunDirectories: true,
                onMessage: message =>
                  Effect.sync(() => {
                    if (message._tag === 'Release') released.push(message.snapshotId)
                  }),
              }),
            ),
          )
          yield* coordinator.awaitWorkers(1)

          const root = yield* makeWorkspaceRoot()
          const snapshot = yield* takeSnapshot(root)
          yield* coordinator.syncSnapshot('worker-1', snapshot)
          const results = yield* coordinator.runShard({ workerId: 'worker-1', snapshotId: snapshot.id, shard: 0, attempt: 0, files: ['tests/one.test.mjs'] })
          assert.deepStrictEqual(
            results.map(result => result.exitCode),
            [0],
          )
          const runDirectory = path.join(home, 'runs', snapshot.id)
          assert.isTrue(yield* fs.exists(runDirectory))

          const workers = yield* awaitCacheReports(coordinator, live =>
            live.some(worker => reportedRuns(worker).some(([id, active]) => id === snapshot.id && !active)),
          )
          const idle = workers.find(worker => worker.id === 'worker-1')
          assert.deepStrictEqual(idle === undefined ? [] : reportedRuns(idle), [[snapshot.id, false]])

          const id = `worker-run:worker-1/${snapshot.id}`
          assert.deepStrictEqual(
            (yield* kernel.invoke(leftoversList, { kinds: ['worker-run'], olderThanDays: 0 })).items.map(item => item.id),
            [id],
          )

          const requested = yield* kernel.invoke(leftoversRemove, { ids: [id], olderThanDays: 0, confirm: true })
          // The worker was asked; it has said nothing about having deleted the directory, so nothing says it did.
          assert.deepStrictEqual(requested.outcomes, [
            { id, removed: false, message: `Clean-up requested on worker-1 for run folder ${snapshot.id}: the worker has not confirmed deletion.` },
          ])

          // The report that follows is the worker's own word: the request arrived, and it kept what it was asked to drop.
          yield* awaitNextCacheReport(coordinator)
          assert.deepStrictEqual(released, [snapshot.id])
          assert.isTrue(yield* fs.exists(runDirectory))
          assert.deepStrictEqual(
            (yield* kernel.invoke(leftoversList, { kinds: ['worker-run'], olderThanDays: 0 })).items.map(item => item.id),
            [id],
          )

          // An id the fresh scan does not list reaches no worker: the refusal is the whole answer.
          const absent = 'worker-run:worker-1/not-a-run-directory'
          const refused = yield* kernel.invoke(leftoversRemove, { ids: [absent], olderThanDays: 0, confirm: true })
          assert.deepStrictEqual(refused.outcomes, [{ id: absent, removed: false, message: 'Not a current leftover: run leftovers.list again.' }])
          yield* awaitNextCacheReport(coordinator)
          assert.deepStrictEqual(released, [snapshot.id])
          assert.isTrue(yield* fs.exists(runDirectory))
        }),
      ),
    15_000,
  )
})
