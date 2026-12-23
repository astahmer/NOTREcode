import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const stub = new URL('./warm-lander-stub.sh', import.meta.url).pathname

describe('warm lander', () => {
  it.effect(
    "answers the gate's own Node commands as a fresh start does, and ends with the stub that started it",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const handle = yield* spawner.spawn(ChildProcess.make('bash', [stub], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', extendEnv: true }))
        const [code, stdout, stderr] = yield* Effect.all(
          [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
          { concurrency: 'unbounded' },
        )
        assert.strictEqual(Number(code), 0, `${stdout}\n${stderr}`)
        assert.match(stdout, /pass=18 fail=0/u)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Fourteen Node starts, four at a time: 3 s on an idle host, ten times that on a loaded one.
    60_000,
  )
})
