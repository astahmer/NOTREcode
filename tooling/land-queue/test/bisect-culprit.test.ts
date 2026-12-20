import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A red batch bisects into halves (`land-git.sh land`): a green half lands, only a red half recurses, and the line it
 * isolates is refused as `culprit-of-batch=<N>` of the batch it came from, so the ledger says which line sank which batch.
 * The shell stub sources the real `land()` and fakes the staging and the gate.
 */
const timeout = 60_000
const stub = new URL('./bisect-culprit-stub.sh', import.meta.url).pathname

describe('land-git bisection', () => {
  it.effect(
    'lands the green halves of a red batch and names the line it isolates the culprit of that batch',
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
