import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `triage` in `land-git.sh` reruns a red on main and alone at the same time. The stub's fake reruns wait for files the stub
 * writes, so a lander that runs one after the other fails it; the refusals it checks need both answers.
 */
/** The stub's parts and their checks. Each triage is a dozen Node starts: on cachyos at load 11 to 13 the parts took 147 s in a row. */
const parts = { one: 8, both: 3, end: 2, system: 4, cap: 6 }
/** Two parts at a time took half of that; a host twice as loaded still ends in time. */
const timeout = 240_000
const lander = new URL('../land-git.sh', import.meta.url).pathname
const stub = new URL('./triage-beside-stub.sh', import.meta.url).pathname

describe('triage-beside', () => {
  it.effect(
    'reruns a red on main and alone at once, and refuses only after both answers',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          yield* Effect.forEach(
            Object.entries(parts),
            ([part, checks]) =>
              Effect.gen(function* () {
                const handle = yield* spawner.spawn(
                  ChildProcess.make('bash', [stub, lander, part], {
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
                assert.include(stdout, `pass=${checks} fail=0`)
              }),
            { concurrency: 2, discard: true },
          )
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
