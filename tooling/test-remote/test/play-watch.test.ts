import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** The parts of `play-watch-stub.sh` and how many checks each makes: one that ran fewer is red. */
const parts = { lines: 14, watch: 19, limit: 10, answer: 4, unit: 4, ends: 2, linux: 11 }

describe.concurrent('the watcher of a PC someone plays on', () => {
  for (const [part, checks] of Object.entries(parts))
    it.effect(
      `${part}: ${String(checks)} checks of the stub`,
      () =>
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const handle = yield* spawner.spawn(
            ChildProcess.make('bash', [new URL('./play-watch-stub.sh', import.meta.url).pathname, part], {
              stdin: 'ignore',
              stdout: 'pipe',
              stderr: 'inherit',
              extendEnv: true,
            }),
          )
          const stdout = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          assert.include(stdout, `pass=${String(checks)} fail=0`)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      60_000,
    )
})
