import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, Exit, Option, Ref, Schedule } from 'effect'
import { devServer } from '@notrecode/web-testing'

/**
 * A web test that fails after it started the dev entry leaves no child behind (golden rule 13): the scope's finalizer ends
 * the whole process group, so a red test costs the run its minutes and nothing else. Seven `apps/web/src/dev.ts --port 0`
 * processes stayed under `~/wt/_lander` for days because a killed run closes no scope; this covers the other half — a
 * test whose own body dies while its server is up.
 *
 * The dev entry is the real one, on a fresh scripted home. No page is opened: the claim is about the process, and a
 * browser would only add its own boot to the test.
 */

/** `true` once `pid` is gone, or fails the test naming what still holds the group. */
const gone = (options: { readonly pid: number; readonly group: boolean; readonly within: `${number} seconds` }) =>
  Effect.gen(function* () {
    const host = yield* Host
    const alive = () => (options.group ? host.isGroupAlive(options.pid) : host.isAlive(options.pid))
    const stopped = yield* alive().pipe(
      Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: running => running }),
      Effect.timeoutOption(options.within),
    )
    assert.isTrue(Option.isSome(stopped), `the dev server${options.group ? "'s process group" : ''} (pid ${options.pid}) is gone`)
  })

describe('a web test that fails leaves nothing running', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'the dev server of a test that died after starting it is gone, with its process group',
      () =>
        Effect.gen(function* () {
          const host = yield* Host
          const pid = yield* Ref.make(0)
          const failed = yield* Effect.scoped(
            Effect.gen(function* () {
              const { ready } = yield* devServer('[]', { server: 'own' })
              yield* Ref.set(pid, ready.pid)
              assert.isTrue(yield* host.isAlive(ready.pid), 'the dev server runs while the test does')
              // What a red test does after its assertions: the body dies, and the scope must still take the child.
              return yield* Effect.die(new Error('the test fails here, as a red test does'))
            }),
          ).pipe(Effect.exit)
          assert.isTrue(Exit.isFailure(failed), 'the test body failed')
          const devPid = yield* Ref.get(pid)
          assert.isAbove(devPid, 0, 'the dev entry started before the failure')
          yield* gone({ pid: devPid, group: false, within: '10 seconds' })
          yield* gone({ pid: devPid, group: true, within: '10 seconds' })
        }),
      // A cold Vite start on a loaded machine takes tens of seconds; the exit after the failure follows within 1 s.
      180_000,
    )
  })
})
