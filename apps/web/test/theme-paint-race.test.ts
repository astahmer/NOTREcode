// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { pageThemeDecorations } from '@notrecode/web-plugin/page-sources'
import { themeDecorations } from '../src/web/theme-decorations.gen.ts'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { themeCatalog } from '@notrecode/themes'
import type { TransportClient } from '@notrecode/transport/client'
import { Deferred, Effect, Fiber } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { ThemePart } from '@notrecode/web-plugin/theme-part'

/**
 * Switching to a built-in theme while a contributed theme's paint is still reading `ui.contributions` takes the
 * decoration down for good: the older paint, answered late, draws nothing. The Settings › Appearance system test saw
 * Dracula's night sky stay up after Default was picked, when the `web.theme` echo of the Dracula choice repainted it.
 *
 * Red-first: before the paints were ordered, the older Dracula paint drew its sky over Default in both cases.
 */

const dracula = { mode: 'dark', name: 'dracula' } as const
const builtIn = { mode: 'dark', name: 'default' } as const
const decoration = () => document.getElementById('notre-theme-decoration')

/** Opens to let the held reads answer; `asked` completes once a read is waiting on it. */
interface Gate {
  open: Deferred.Deferred<void>
  asked: Deferred.Deferred<void>
}

const gateOf = Effect.fn('theme paint gate')(function* () {
  return { open: yield* Deferred.make<void>(), asked: yield* Deferred.make<void>() }
})

/** A kernel answering `ui.contributions` with the real catalog, each answer held until the test opens the gate. */
const kernelWith = Effect.fn('theme paint kernel')(function* (gate: { current: Gate }) {
  const kernel = yield* SceneKernel.make({
    scene: 'themes',
    // The wire's JSON, as the server encodes it.
    fixtures: [{ operation: uiContributions.id, reply: { ok: true, output: JSON.parse(JSON.stringify(themeCatalog)) } }],
  })

  const client: TransportClient = {
    ...kernel.client,
    invoke: (operation, input, options) =>
      Effect.suspend(() => {
        const held = gate.current
        return Deferred.succeed(held.asked, undefined).pipe(
          Effect.andThen(Deferred.await(held.open)),
          Effect.andThen(kernel.client.invoke(operation, input, options)),
        )
      }),
  }
  return KernelClient.of(client)
})

pageThemeDecorations.provide(() => Promise.resolve(themeDecorations))

describe('Painting a theme while an older paint is in flight', () => {
  it.effect('keeps the decoration down when a built-in theme follows a late contributed paint', () =>
    Effect.gen(function* () {
      const gate = { current: yield* gateOf() }
      yield* Deferred.succeed(gate.current.open, undefined)
      const client = yield* kernelWith(gate)
      const paint = (theme: typeof dracula | typeof builtIn) => Effect.provideService(ThemePart.paint(theme), KernelClient, client)

      // Dracula up, then the echo of that choice repaints it while the person picks Default.
      yield* paint(dracula)
      assert.isNotNull(decoration(), 'Dracula draws its sky')
      gate.current = yield* gateOf()
      const echo = yield* Effect.forkChild(paint(dracula))
      yield* Deferred.await(gate.current.asked)
      yield* paint(builtIn)
      assert.isNull(decoration(), 'Default takes the sky down')
      yield* Deferred.succeed(gate.current.open, undefined)
      yield* Fiber.join(echo)
      assert.isNull(decoration(), 'the late Dracula paint draws nothing')
      assert.isUndefined(document.documentElement.dataset['decorated'])

      // Nothing up yet: a Dracula pick still reading, then Default.
      gate.current = yield* gateOf()
      const pick = yield* Effect.forkChild(paint(dracula))
      yield* Deferred.await(gate.current.asked)
      yield* paint(builtIn)
      yield* Deferred.succeed(gate.current.open, undefined)
      yield* Fiber.join(pick)
      assert.isNull(decoration(), 'the late Dracula pick draws nothing')
    }),
  )
})
