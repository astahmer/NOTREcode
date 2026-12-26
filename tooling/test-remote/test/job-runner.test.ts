import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** The parts of `job-runner-stub.sh` and how many checks each makes: one that ran fewer is red. */
const parts = { floor: 5, wait: 7, shard: 4, memory: 3, workers: 11, keeps: 8, closed: 6, outlives: 3, cut: 2, checkout: 10 }

describe.concurrent('the job runner of a fleet host', () => {
  for (const [part, checks] of Object.entries(parts))
    it.effect(
      `${part}: ${String(checks)} checks of the stub`,
      () =>
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const handle = yield* spawner.spawn(
            ChildProcess.make('bash', [new URL('./job-runner-stub.sh', import.meta.url).pathname, part], {
              stdin: 'ignore',
              stdout: 'pipe',
              stderr: 'inherit',
              extendEnv: true,
            }),
          )
          const stdout = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          assert.include(stdout, `pass=${String(checks)} fail=0`)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // Some hundred short processes and real git: a loaded host takes many times what a free one does.
      60_000,
    )
})
