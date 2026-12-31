import { assert, describe, it } from '@effect/vitest'
import { Host, type HostShape } from '@notrecode/host'
import { Deferred, Duration, Effect, Ref } from 'effect'
import { boundedDaemon } from '../src/shared-server/daemon.ts'

type Sent = Parameters<HostShape['signal']>[0]

/**
 * 2026-12-24: `notre daemon` closed its port and database and removed its slot, then lived on idle for hours, held by
 * something still registered in the event loop. A daemon that stopped serving now ends its process within the grace.
 */
describe('a shared server that stopped serving', () => {
  const recorder = Effect.gen(function* () {
    const host = yield* Host
    const signals = yield* Ref.make<ReadonlyArray<Sent>>([])
    const signaled = yield* Deferred.make<void>()
    const fake: HostShape = {
      ...host,
      activeResources: Effect.succeed(['Timeout']),
      signal: input => Ref.update(signals, all => [...all, input]).pipe(Effect.andThen(Deferred.succeed(signaled, undefined))),
    }

    return { host: fake, signals, signaled }
  })

  it.live('forces its process out once the grace elapses, whatever still holds the event loop', () =>
    Effect.gen(function* () {
      const seen = yield* recorder
      const code = yield* boundedDaemon({ grace: Duration.millis(20), serving: Effect.succeed(0) }).pipe(Effect.provideService(Host, seen.host))
      assert.strictEqual(code, 0)

      yield* Deferred.await(seen.signaled)
      assert.deepStrictEqual(yield* Ref.get(seen.signals), [{ pid: seen.host.pid, signal: 'SIGKILL' }])
    }),
  )
})
