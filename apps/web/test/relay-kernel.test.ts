import { assert, describe, it } from '@effect/vitest'
import { type TransportClient, Unauthenticated } from '@notrecode/transport/client'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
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

  /**
   * M71: one phone reaches several threads, and losing one (Share › Remove, its invitation expired) leaves the device
   * welcomed. The page used to mount the shell on the lost thread and print the raw refusal in each panel; the relay
   * plugin now looks at the connected client first (`opened`), and a page it draws instead holds the shell back.
   */
  const welcomed = Effect.fn('relay kernel welcomed')(function* () {
    const scene = yield* SceneKernel.make({ scene: 'relay-kernel-opened', fixtures: [] })

    return KernelClient.of(scene.client)
  })

  it.effect('a page drawn once the dial is welcomed holds the shell back', () =>
    Effect.gen(function* () {
      const client = yield* welcomed()
      const seen = yield* Ref.make<TransportClient | undefined>(undefined)
      const layer = relayKernel({
        kernel: () => Layer.succeed(KernelClient, client),
        refused: () => Effect.die('the device itself was welcomed'),
        reload: Effect.void,
        opened: opened => Effect.andThen(Ref.set(seen, opened), Effect.never),
      })
      const fiber = yield* Effect.forkChild(Effect.scoped(Layer.build(layer)))
      yield* Effect.yieldNow
      assert.strictEqual(yield* Ref.get(seen), client, 'the relay plugin looks at the connected client')
      assert.isUndefined(fiber.pollUnsafe(), 'and the shell waits forever instead of printing the refusal')
      yield* Fiber.interrupt(fiber)
    }),
  )

  it.effect('the shell mounts once the look is done', () =>
    Effect.gen(function* () {
      const client = yield* welcomed()
      const looked = yield* Ref.make(0)
      const layer = relayKernel({
        kernel: () => Layer.succeed(KernelClient, client),
        refused: () => Effect.die('the device itself was welcomed'),
        reload: Effect.void,
        opened: () => Ref.update(looked, count => count + 1),
      })
      yield* Effect.scoped(Layer.build(layer))
      assert.strictEqual(yield* Ref.get(looked), 1)
    }),
  )
})
