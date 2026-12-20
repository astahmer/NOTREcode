import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Cause, Deferred, Effect, Fiber, FileSystem, Path, Queue, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A host takes at most `NOTRECODE_TEST_REMOTE_SLOTS` runs at once, whoever sends them: the laptops of two people, or two
 * threads on one, each start their own fleet worker there, so only a lock on the host itself can count them. The test
 * holds the only slot with `flock`, starts the real `worker.sh`, reads that it waits, frees the slot and reads that the
 * shard then runs — no sleep, each step waits on the line before it. A host whose lander holds its landing lock takes
 * no run at all: the gate's parallel steps need the whole machine (2026-12-18: three gates on cachyos timed out at
 * 125 s per step beside a remote test run).
 */

const worker = new URL('../worker.sh', import.meta.url)
const shardLine = '[scratch] the shard ran'

const scratchWorkspace = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(root, 'node_modules', 'vitest'), { recursive: true })
    yield* fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    yield* fs.writeFileString(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    yield* fs.writeFileString(path.join(root, 'package.json'), '{"name":"notrecode-test-remote-slots","version":"0.0.0"}\n')
    yield* fs.writeFileString(path.join(root, 'node_modules', 'vitest', 'vitest.mjs'), `console.log('${shardLine}')\n`)
    yield* fs.makeDirectory(path.join(root, 'tooling', 'test-remote'), { recursive: true })
    yield* fs.writeFileString(path.join(root, 'tooling', 'test-remote', 'worker.ts'), '// scratch fixture: a host with no sleep inhibitor\n')
  })

describe('the runs one host takes at once', () => {
  it.live(
    'waits for a free slot, then runs the shard',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worker-slots-' })
        const workspace = path.join(root, 'workspace')
        yield* scratchWorkspace(workspace)
        const cache = path.join(root, 'cache-home', 'notrecode', 'test-remote')
        yield* fs.makeDirectory(cache, { recursive: true })

        // The other run: holds slot 1 until its stdin closes, and says when it has it.
        const release = yield* Queue.unbounded<Uint8Array, Cause.Done>()
        const holder = yield* spawner.spawn(
          ChildProcess.make('flock', [path.join(cache, 'slot-1'), 'sh', '-c', 'echo held; cat >/dev/null'], {
            stdin: Stream.fromQueue(release),
          }),
        )
        yield* holder.stdout.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter(line => line === 'held'),
          Stream.runHead,
        )

        const script = yield* path.fromFileUrl(worker)
        const run = yield* spawner.spawn(
          ChildProcess.make('bash', [script, 'unit'], {
            cwd: workspace,
            env: {
              XDG_CACHE_HOME: path.join(root, 'cache-home'),
              HOME: workspace,
              CI: '1',
              NOTRECODE_TEST_REMOTE_SLOTS: '1',
              // This test itself runs inside a remote worker's try-slot shard; the run it starts must wait instead.
              NOTRECODE_TEST_REMOTE_TRY_SLOT: '0',
            },
            extendEnv: true,
            stdin: 'ignore',
          }),
        )
        const waiting = yield* Deferred.make<void>()
        const stderr = yield* run.stderr.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.tap(line => (line.includes('waiting for a slot') ? Deferred.succeed(waiting, undefined) : Effect.void)),
          Stream.runCollect,
          Effect.forkScoped,
        )
        const stdout = yield* run.stdout.pipe(Stream.decodeText, Stream.mkString, Effect.forkScoped)
        yield* Deferred.await(waiting)
        yield* Queue.end(release)
        const exitCode = yield* run.exitCode
        const out = yield* Fiber.join(stdout)
        const err = yield* Fiber.join(stderr)
        assert.strictEqual(Number(exitCode), 0, `the run failed: ${err.join('\n')}`)
        assert.include(out, shardLine, 'the shard ran once the slot was free')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One real `pnpm install` on a dependency-free scratch workspace.
    30_000,
  )
})

describe('a host whose lander is gating', () => {
  const runWorker = (input: { readonly lockPid: string; readonly gateShardPid?: string }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worker-lander-' })
      const workspace = path.join(root, 'workspace')
      yield* scratchWorkspace(workspace)
      const lock = path.join(root, 'land-git.lock')
      yield* fs.makeDirectory(lock)
      yield* fs.writeFileString(path.join(lock, 'pid'), `${input.lockPid}\n`)
      const gateShards = path.join(root, 'land-shard-gates')
      yield* fs.makeDirectory(gateShards)
      if (input.gateShardPid !== undefined) yield* fs.writeFileString(path.join(gateShards, input.gateShardPid), '')
      const run = yield* spawner.spawn(
        ChildProcess.make('bash', [yield* path.fromFileUrl(worker), 'unit'], {
          cwd: workspace,
          env: {
            XDG_CACHE_HOME: path.join(root, 'cache-home'),
            HOME: workspace,
            CI: '1',
            NOTRECODE_TEST_REMOTE_TRY_SLOT: '1',
            NOTRECODE_TEST_REMOTE_LANDER_LOCK: lock,
            NOTRECODE_TEST_REMOTE_GATE_SHARDS: gateShards,
          },
          extendEnv: true,
          stdin: 'ignore',
        }),
      )
      const [out, err, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(run.stdout)), Stream.mkString(Stream.decodeText(run.stderr)), run.exitCode],
        {
          concurrency: 'unbounded',
        },
      )

      return { out, err, exitCode: Number(exitCode) }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

  it.live('answers busy at once, so the coordinator gives the shard to another worker', () =>
    Effect.gen(function* () {
      const ran = yield* runWorker({ lockPid: String(process.pid) })
      assert.strictEqual(ran.exitCode, 75, ran.err)
      assert.include(ran.err, '[remote] busy: a landing gate runs on this host')
      assert.notInclude(ran.out, shardLine)
    }),
  )

  it.live("answers busy while another host's landing gate runs a shard here", () =>
    Effect.gen(function* () {
      const ran = yield* runWorker({ lockPid: '2147483646', gateShardPid: String(process.pid) })
      assert.strictEqual(ran.exitCode, 75, ran.err)
      assert.include(ran.err, '[remote] busy: a landing gate shard runs on this host')
      assert.notInclude(ran.out, shardLine)
    }),
  )

  it.live(
    "runs the shard when the lock is a dead lander's",
    () =>
      Effect.gen(function* () {
        const ran = yield* runWorker({ lockPid: '2147483646' })
        assert.strictEqual(ran.exitCode, 0, ran.err)
        assert.include(ran.out, shardLine)
      }),
    30_000,
  )
})
