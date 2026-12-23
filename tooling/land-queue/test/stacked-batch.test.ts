import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A batch of stacked lines (`land-git.sh` `stage`): a line that contains one staged before it adds only its own commits.
 * Real git repositories and a commit graph per case, so the limit is above the default.
 */
const timeout = 60_000
const stub = new URL('./stacked-batch-stub.sh', import.meta.url).pathname

describe('land-git stage', () => {
  it.effect(
    'takes a linear stack as one batch, each commit once, and still splits lines that conflict',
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
