import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Deferred, Effect, FileSystem, Layer, Path, Ref } from 'effect'
import { fleetEnroll, fleetPlugin, fleetRun } from '../src/index.ts'
import { runWorker } from '../src/worker.ts'
import { freeDisk, live } from './cluster.ts'
import { makeTestCoordinator } from '../src/testing.ts'

const batchBytes = 64 * 1024
const fileCount = 40
const fileBytes = 16 * 1024

/** One `Blobs` frame as the worker saw it: the bytes it carried, and whether it was the last batch of its sync. */
interface SeenBatch {
  readonly bytes: number
  readonly last: boolean
}

/** 40 files of 16 KiB each, every one a distinct hash: 640 KiB of bytes no worker holds yet. */
const makeWideWorkspace = Effect.fn('blob batches fixture')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-blob-batches-' })
  yield* Effect.forEach(
    Array.from({ length: fileCount }, (_, index) => index),
    index =>
      fs.writeFileString(
        path.join(root, `file-${String(index).padStart(2, '0')}.txt`),
        String(index)
          .padStart(8, '0')
          .repeat(fileBytes / 8),
      ),
    { discard: true },
  )

  return root
})

/** A coordinator batching at `blobBatchBytes`, and one in-process worker over a real loopback socket that records its frames. */
const startOne = Effect.fn('blob batches cluster')(function* (beforeStore: Effect.Effect<void> = Effect.void) {
  const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000, blobBatchBytes: batchBytes })
  const setup = yield* Layer.build(Layer.merge(Workspace.layer('/blob-batches-installation'), ShellJobs.layer))
  const kernel = yield* makeKernel([toolsCorePlugin(), fleetPlugin({ coordinator })]).pipe(Effect.provide(setup))
  const enrollment = yield* kernel.invoke(fleetEnroll, {})
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-blob-batches-worker-' })
  const batches = yield* Ref.make<ReadonlyArray<SeenBatch>>([])
  yield* Effect.forkScoped(
    Effect.scoped(
      runWorker({
        url: enrollment.url,
        token: enrollment.token,
        workerId: 'worker-1',
        homeDirectory: path.join(home, 'worker-1'),
        slots: 1,
        // A worker makes no kept folder on a nearly full disk, and a temporary folder in memory counts as one.
        probe: freeDisk(64),
        onMessage: message =>
          message._tag === 'Blobs'
            ? Ref.update(batches, seen => [
                ...seen,
                { bytes: message.blobs.reduce((total, blob) => total + blob.content.byteLength, 0), last: message.final !== false },
              ]).pipe(Effect.andThen(beforeStore))
            : Effect.void,
      }),
    ),
  )
  yield* coordinator.awaitWorkers(1)

  return { coordinator, kernel, batches, blobDirectory: path.join(home, 'worker-1', 'blobs') }
})

/**
 * Booting a worker and spawning `sh` over a loopback socket costs a real second on a loaded machine; the deadline only
 * bounds a hung run and asserts nothing about speed.
 */
const deadline = 20_000

describe('fleet blob batches', () => {
  it.live(
    'a cold sync above blobBatchBytes goes in several acknowledged Blobs frames, each under the cap, and the command sees every file',
    () =>
      live(
        Effect.gen(function* () {
          const root = yield* makeWideWorkspace()
          const cluster = yield* startOne()
          const first = yield* cluster.kernel.invoke(fleetRun, { command: 'ls | wc -l', workspace: root, placement: 'remote', fresh: true })
          assert.strictEqual(first.result.stdout.trim(), String(fileCount))
          const cold = yield* Ref.get(cluster.batches)
          assert.isAtLeast(cold.length, 8)
          assert.isTrue(
            cold.every(batch => batch.bytes <= batchBytes),
            `every Blobs frame stays under ${batchBytes} bytes`,
          )
          // One last batch closes the sync: everything before it says `final: false`, so the worker materializes once.
          assert.deepStrictEqual(
            cold.map(batch => batch.last),
            cold.map((_, index) => index === cold.length - 1),
          )
          // The worker holds every blob after the first run: a second identical run re-sends no bytes.
          const second = yield* cluster.kernel.invoke(fleetRun, { command: 'ls | wc -l', workspace: root, placement: 'remote', fresh: true })
          assert.strictEqual(second.result.stdout.trim(), String(fileCount))
          const warm = (yield* Ref.get(cluster.batches)).slice(cold.length)
          assert.deepStrictEqual(
            warm.filter(batch => batch.bytes > 0),
            [],
          )
        }),
      ),
    deadline,
  )

  it.live(
    'a kept folder gets a cold sync in batches under the cap too, and its last batch travels with the command',
    () =>
      live(
        Effect.gen(function* () {
          const root = yield* makeWideWorkspace()
          const cluster = yield* startOne()
          const first = yield* cluster.kernel.invoke(fleetRun, { command: 'ls | wc -l', workspace: root, placement: 'remote' })
          assert.strictEqual(first.result.stdout.trim(), String(fileCount))
          const cold = yield* Ref.get(cluster.batches)
          assert.isAtLeast(cold.length, 7)
          assert.isTrue(
            cold.every(batch => batch.bytes <= batchBytes && !batch.last),
            'every Blobs frame stays under the cap and none closes the sync',
          )
          const second = yield* cluster.kernel.invoke(fleetRun, { command: 'ls | wc -l', workspace: root, placement: 'remote' })
          assert.strictEqual(second.result.stdout.trim(), String(fileCount))
          assert.strictEqual((yield* Ref.get(cluster.batches)).length, cold.length, 'the second command sends no Blobs frame')
        }),
      ),
    deadline,
  )

  it.live(
    'a kept folder gets its next batch before the worker stored the one before, and no partial file stays behind',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const root = yield* makeWideWorkspace()
          // The worker holds its first batch back until a second one is here: sent one at a time, neither would ever move.
          const secondArrived = yield* Deferred.make<void>()
          let arrived = 0
          const cluster = yield* startOne(
            Effect.suspend(() => {
              arrived += 1
              return arrived === 1 ? Deferred.await(secondArrived) : Effect.asVoid(Deferred.succeed(secondArrived, undefined))
            }),
          )
          const ran = yield* cluster.kernel.invoke(fleetRun, { command: 'ls | wc -l', workspace: root, placement: 'remote' })
          assert.strictEqual(ran.result.stdout.trim(), String(fileCount))
          const stored = yield* fs.readDirectory(cluster.blobDirectory)
          assert.strictEqual(stored.length, fileCount)
          assert.deepStrictEqual(
            stored.filter(name => name.endsWith('.tmp')),
            [],
          )
        }),
      ),
    deadline,
  )

  it.live(
    'a worker sharing a blob cache with an earlier session sends no bytes again and materializes from the cache',
    () =>
      live(
        Effect.gen(function* () {
          const root = yield* makeWideWorkspace()
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
          const setup = yield* Layer.build(Layer.merge(Workspace.layer('/blob-batches-installation'), ShellJobs.layer))
          const kernel = yield* makeKernel([toolsCorePlugin(), fleetPlugin({ coordinator })]).pipe(Effect.provide(setup))
          const enrollment = yield* kernel.invoke(fleetEnroll, {})
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-shared-blobs-' })
          const blobCacheDirectory = path.join(home, 'shared-blobs')
          const seen = yield* Ref.make<ReadonlyArray<SeenBatch>>([])
          const start = (workerId: string) =>
            Effect.forkScoped(
              Effect.scoped(
                runWorker({
                  url: enrollment.url,
                  token: enrollment.token,
                  workerId,
                  homeDirectory: path.join(home, `home-${workerId}`),
                  blobCacheDirectory,
                  slots: 1,
                  onMessage: message =>
                    message._tag === 'Blobs'
                      ? Ref.update(seen, batches => [
                          ...batches,
                          { bytes: message.blobs.reduce((total, blob) => total + blob.content.byteLength, 0), last: message.final !== false },
                        ])
                      : Effect.void,
                }),
              ),
            )
          yield* start('worker-1')
          yield* coordinator.awaitWorkers(1)
          const first = yield* kernel.invoke(fleetRun, { command: 'ls | wc -l', workspace: root, placement: 'remote', fresh: true, workerId: 'worker-1' })
          assert.strictEqual(first.result.stdout.trim(), String(fileCount))
          const cold = yield* Ref.get(seen)
          assert.isAbove(
            cold.reduce((total, batch) => total + batch.bytes, 0),
            0,
            'the first session sends the workspace once',
          )
          const cached = yield* fs.readDirectory(blobCacheDirectory)
          assert.isAtLeast(cached.length, fileCount)

          yield* start('worker-2')
          yield* coordinator.awaitWorkers(2)
          const second = yield* kernel.invoke(fleetRun, { command: 'ls | wc -l', workspace: root, placement: 'remote', fresh: true, workerId: 'worker-2' })
          assert.strictEqual(second.result.stdout.trim(), String(fileCount), 'the second session materializes every file from the shared cache')
          const warm = (yield* Ref.get(seen)).slice(cold.length)
          assert.deepStrictEqual(
            warm.filter(batch => batch.bytes > 0),
            [],
            'the second session sends no blob bytes',
          )
        }),
      ),
    deadline,
  )
})
