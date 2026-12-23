import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * The second half of a split batch waits, bounded, until the queue pushed the green half in front of it (`land-git.sh`
 * `await_pushed`), so it is gated on the main it will be pushed to. The stub runs the real `land()` over a real clone and
 * origin; only the gate and the queue host's push are stand-ins.
 */
const timeout = 60_000
const stub = new URL('./await-pushed-stub.sh', import.meta.url).pathname

describe('land-git await_pushed', () => {
  it.effect(
    'gates the second half on top of the first once that is on main, and never waits for good',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const handle = yield* spawner.spawn(
            ChildProcess.make('bash', [stub], {
              stdin: 'ignore',
              stdout: 'pipe',
              stderr: 'pipe',
              extendEnv: true,
            }),
          )
          const [code, stdout, stderr] = yield* Effect.all(
            [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
            { concurrency: 'unbounded' },
          )
          assert.strictEqual(Number(code), 0, `${stdout}\n${stderr}`)
          assert.match(stdout, /pass=[1-9]\d* fail=0/u)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
