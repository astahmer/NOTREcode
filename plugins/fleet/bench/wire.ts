// What one snapshot sync costs on the wire: bytes each way (counted by a TCP proxy, WebSocket framing included), wall
// time, and the longest the coordinator's event loop was blocked. Coordinator and worker share this process, so the block
// covers both ends. Every run syncs to a fresh worker, so every blob crosses.
// Run: node plugins/fleet/bench/wire.ts [tree]   (default: this repo's plugins/ directory)
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { Effect, FileSystem, Path, Stdio } from 'effect'
import { takeSnapshot } from '../src/snapshot.ts'
import { runWorker } from '../src/worker.ts'
import { platformLayer, startCluster } from '../test/cluster.ts'
import { startWireProxy } from '../test/wire-proxy.ts'

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`
const median = (values: ReadonlyArray<number>) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0

/**
 * The longest the event loop went without running a 1 ms timer, minus that millisecond: how long something held the
 * loop. A timer and not an Effect schedule, so the probe does not queue behind the fibers it measures.
 */
const watchLoop = () => {
  let last = performance.now()
  let longest = 0
  const timer = setInterval(() => {
    const now = performance.now()
    longest = Math.max(longest, now - last - 1)
    last = now
  }, 1)
  return () => {
    clearInterval(timer)
    return longest
  }
}

const syncOnce = (root: string, run: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cluster = yield* startCluster({ workers: 0 })
      const workerId = `bench-${run}`
      const enrollment = cluster.join(workerId)
      const proxy = yield* startWireProxy(enrollment.url)
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-wire-bench-' })
      yield* Effect.forkScoped(Effect.scoped(runWorker({ ...enrollment, url: proxy.url, homeDirectory: path.join(home, workerId), slots: 1 })))
      yield* cluster.coordinator.awaitWorker(workerId)
      const snapshot = yield* takeSnapshot(root)
      const before = { ...proxy.count }
      const stopWatching = watchLoop()
      const startedAt = performance.now()
      const stats = yield* cluster.coordinator.syncSnapshot(workerId, snapshot)
      const wallMs = performance.now() - startedAt
      const maxBlockMs = stopWatching()

      return {
        files: snapshot.manifest.length,
        content: stats.bytes,
        down: proxy.count.coordinatorToWorker - before.coordinatorToWorker,
        up: proxy.count.workerToCoordinator - before.workerToCoordinator,
        wallMs,
        maxBlockMs,
      }
    }),
  )

const main = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = path.resolve((yield* (yield* Stdio.Stdio).args)[0] ?? path.join(import.meta.dirname, '..', '..'))
  const runs = yield* Effect.forEach([1, 2, 3], run => syncOnce(root, run))
  const first = runs[0]
  if (first === undefined) return
  console.log(`tree ${root}: ${first.files} files, ${mib(first.content)} of content`)
  for (const run of runs)
    console.log(
      `  run: wire ${mib(run.down)} down + ${mib(run.up)} up, wall ${Math.round(run.wallMs)} ms, max event-loop block ${Math.round(run.maxBlockMs)} ms`,
    )
  console.log(
    `median of ${runs.length}: wire ${mib(median(runs.map(run => run.down)))} down (${(median(runs.map(run => run.down)) / first.content).toFixed(2)}× content), wall ${Math.round(median(runs.map(run => run.wallMs)))} ms, max block ${Math.round(median(runs.map(run => run.maxBlockMs)))} ms`,
  )
})

NodeRuntime.runMain(main.pipe(Effect.provide(platformLayer)))
