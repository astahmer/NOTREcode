import { Component } from '@effect/ui'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Exit, Layer, Option } from 'effect'
import type { PluginScenes } from '@notrecode/ui-scenes/contracts'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'

/** The scene kernel, from this package so a test and the helpers name one copy of it (a lander clone reached through two paths saw two). */
export { SceneKernel }

/**
 * The scene half of the kit, safe under happy-dom: no Playwright, no process. A plugin's scene test mounts its real
 * island against the scene's fake kernel exactly as `apps/web/sandbox/mount.ts` draws it in the browser.
 */

/** The fake kernel of one declared scene: an undeclared id is the test's own mistake, named. */
export const sceneKernelFor = (options: { readonly scenes: PluginScenes; readonly id: string }) => {
  const found = options.scenes.scenes.find(each => each.id === options.id)
  if (found === undefined) throw new Error(`scene ${options.id} is not declared by ${options.scenes.plugin}`)

  return Effect.runSync(SceneKernel.make({ scene: options.id, fixtures: found.fixtures }))
}

/** The failure a faked call ended with, whatever kind of failure it is: the kernel resolves it, the scene refuses it. */
export const failureOf = <A, E>(effect: Effect.Effect<A, E>): E => Option.getOrThrow(Exit.findErrorOption(Effect.runSync(Effect.exit(effect))))

/**
 * An island as the viewer mounts it: its own layers, the scene's fake kernel as its `KernelClient` and the island's
 * params (a thread id, a panel's input), so the component under test is the one the browser draws.
 */
export const mountIsland = <C extends Component.Any>(options: {
  readonly component: C
  readonly layers: ReadonlyArray<Layer.Any>
  readonly kernel: SceneKernel
  readonly params?: Readonly<Record<string, string>>
}) =>
  Component.provide([
    ...options.layers,
    Layer.succeed(KernelClient, KernelClient.of(options.kernel.client)),
    Layer.succeed(IslandParams, options.params ?? {}),
  ])(options.component)
