import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `unit_tests` in `land-git.sh` starts the floor (the tree guards and the line's own test files) beside the selection and
 * the other hosts' shards beside the floor. The stub's fake selector, shard and Vitest wait for each other, so a lander
 * that runs them one after the other fails it.
 */
const timeout = 60_000
const stub = new URL('./floor-early-stub.sh', import.meta.url).pathname

/** One part of the stub: each starts the real `unit_tests` many times, so together they come near the limit on a busy host. */
const part = (name: 'order' | 'settings') =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const lander = new URL('../land-git.sh', import.meta.url).pathname
      const handle = yield* spawner.spawn(ChildProcess.make('bash', [stub, lander, name], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', extendEnv: true }))
      const [code, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )
      assert.strictEqual(Number(code), 0, `${stdout}\n${stderr}`)
      assert.match(stdout, name === 'order' ? /pass=20 fail=0/u : /pass=4 fail=0/u)
    }),
  ).pipe(Effect.provide(NodeServices.layer))

describe('floor-early', () => {
  it.effect('starts the floor and the shards at once, and refuses a red in any of them', () => part('order'), timeout)

  it.effect('runs every selected file once with the default LAND_RELATED and LAND_RED_BEFORE', () => part('settings'), timeout)
})
