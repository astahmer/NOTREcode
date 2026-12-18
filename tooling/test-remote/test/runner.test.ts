import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Path } from 'effect'
import { startCluster, live, makeWorkspace } from '../../../plugins/fleet/test/cluster.ts'
import { runOnWorker } from '../runner.ts'

it.live(
  'forwards fleet output before exit and preserves a failed program’s exit status',
  () =>
    live(
      Effect.gen(function* () {
        const cluster = yield* startCluster({ workers: 1 })
        const ready = yield* Deferred.make<void>()
        const output: string[] = []
        const fiber = yield* Effect.forkScoped(
          runOnWorker({
            kernel: cluster.kernel,
            command: {
              workerId: 'worker-1',
              binary: process.execPath,
              args: ['-e', 'process.stdout.write("ready\\n"); process.stderr.write("failure\\n"); process.exitCode = 7'],
            },
            stdout: text => Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.sync(() => output.push(text))), Effect.asVoid),
            stderr: text => Effect.sync(() => void output.push(text)),
          }),
        )
        yield* Deferred.await(ready)
        const result = yield* Fiber.join(fiber)
        assert.equal(result.exitCode, 7)
        assert.equal(result.worker, 'worker-1')
        assert.include(output.join(''), 'ready')
        assert.include(result.summary.join('\n'), 'failure')
      }),
    ),
  // A real loopback worker plus a real child process.
  15_000,
)

it.live(
  'a shard is killed only after its wall runs out following the worker’s started frame',
  () =>
    live(
      Effect.gen(function* () {
        const cluster = yield* startCluster({ workers: 1 })
        // Says it started after 150 ms, then keeps running: the 200 ms wall starts at that frame, not at the queue.
        const script = 'setTimeout(() => process.stderr.write("[remote] started\\n"), 150); setTimeout(() => process.exit(0), 2_000)'
        const result = yield* runOnWorker({
          kernel: cluster.kernel,
          wallMs: 200,
          command: { workerId: 'worker-1', binary: process.execPath, args: ['-e', script] },
          stdout: () => Effect.void,
          stderr: () => Effect.void,
        })
        assert.isTrue(result.timedOut, 'a shard past its wall after starting is a timeout, not a queued run that never began')
        assert.equal(result.exitCode, 1)
      }),
    ),
  // A real loopback worker plus a real child process and its two timers.
  15_000,
)

it.live(
  'waiting for a slot is not the shard’s time: a late started frame still gets its whole wall',
  () =>
    live(
      Effect.gen(function* () {
        const cluster = yield* startCluster({ workers: 1 })
        // Queued for 300 ms (a slot wait), then started, then 500 ms of work inside a 1.5 s wall: it must finish, with
        // margins a loaded host cannot eat (a 220 ms margin was flaky on the worker under load).
        const script = 'setTimeout(() => process.stderr.write("[remote] started\\n"), 300); setTimeout(() => process.exit(0), 800)'
        const result = yield* runOnWorker({
          kernel: cluster.kernel,
          wallMs: 1_500,
          command: { workerId: 'worker-1', binary: process.execPath, args: ['-e', script] },
          stdout: () => Effect.void,
          stderr: () => Effect.void,
        })
        assert.isFalse(result.timedOut, `the wall must start at the started frame, not at the queue (${String(result.timedOut)})`)
        assert.equal(result.exitCode, 0)
      }),
    ),
  // A real loopback worker plus a real child process and its two timers.
  15_000,
)

it.live(
  'a file the shard rewrote (a NOTRECODE_SCREENSHOTS=1 recording) comes back into this workspace, and the run says so',
  () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const cluster = yield* startCluster({ workers: 1 })
        const workspace = yield* makeWorkspace([])
        const output: string[] = []
        const result = yield* runOnWorker({
          kernel: cluster.kernel,
          command: {
            workerId: 'worker-1',
            binary: 'sh',
            args: ['-c', 'printf recorded > recording.txt'],
            workspace: workspace.root,
          },
          stdout: () => Effect.void,
          stderr: text => Effect.sync(() => void output.push(text)),
        })
        assert.equal(result.exitCode, 0)
        assert.equal(yield* fs.readFileString(path.join(workspace.root, 'recording.txt')), 'recorded')
        assert.include(output.join(''), '[remote] wrote 1 file the shard changed back into this workspace')
      }),
    ),
  // A real loopback worker plus a real child process.
  15_000,
)
