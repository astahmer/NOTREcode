import { assert, describe, it } from '@effect/vitest'
import { Unauthenticated } from '@notrecode/transport/client'
import { Effect, Fiber, Layer, Option, Ref } from 'effect'
import { KernelClient } from '../src/web/kernel-client.ts'
import { relayKernel } from '../src/web/relay-kernel.ts'

/**
 * D122: a relay phone the installation refused (revoked, its invitation over) reloaded to a blank page, because the relay
 * connection died on the refused first dial with nothing drawn. `relayKernel` draws the access-ended page instead, and an
 * open page whose reconnect is refused reloads onto that first dial.
 */

describe('the relay connection of a refused device', () => {
  it.effect('a refused first dial draws the refusal page from its reason and never mounts the shell', () =>
    Effect.gen(function* () {
      const refused = yield* Ref.make<string | undefined>(undefined)
      const layer = relayKernel({
        kernel: () => Layer.effect(KernelClient, Effect.fail(new Unauthenticated({ reason: 'device revoked' }))),
        refused: reason => Effect.andThen(Ref.set(refused, reason), Effect.never),
        reload: Effect.void,
      })
      const fiber = yield* Effect.forkChild(Effect.scoped(Layer.build(layer)))
      yield* Effect.yieldNow
      assert.strictEqual(yield* Ref.get(refused), 'device revoked', 'the page is drawn from the refusal’s reason')
      assert.isUndefined(fiber.pollUnsafe(), 'and the shell waits forever instead of dying blank')
      yield* Fiber.interrupt(fiber)
    }),
  )

  it.effect('a refusal on reconnect reloads the page, offering no other credential', () =>
    Effect.gen(function* () {
      const reloads = yield* Ref.make(0)
      const asked = yield* Ref.make<Option.Option<string> | undefined>(undefined)
      const layer = relayKernel({
        kernel: renewToken =>
          Layer.effect(
            KernelClient,
            Effect.gen(function* () {
              yield* Ref.set(asked, yield* renewToken)
              return yield* Effect.die('a connected client is not needed here')
            }),
          ),
        refused: () => Effect.never,
        reload: Ref.update(reloads, count => count + 1),
      })
      yield* Effect.exit(Effect.scoped(Layer.build(layer)))
      assert.strictEqual(yield* Ref.get(reloads), 1)
      assert.deepStrictEqual(yield* Ref.get(asked), Option.none())
    }),
  )
})
