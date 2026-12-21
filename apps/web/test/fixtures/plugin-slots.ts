import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Path, type Schema } from 'effect'
import type { SceneFixtureEntry, SceneReply } from '@notrecode/web-testing/scenes/contracts'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { pluginModules, type StreamById } from './plugin-modules.ts'

/**
 * One slot item a plugin declares, as its producer declares it: a module in its `ui/` folder, on the plugin UI API. Without a
 * slot it is a panel kind, mounted on its panel params.
 */
interface SlotModule {
  readonly slot?: string
  readonly id: string
  readonly module: string
}

/**
 * A plugin's real slot modules on the plugin UI API, as the page hosts them: served from the plugin's `ui/` folder
 * over a real kernel, loaded through the docklayout registry, and each mounted as the island the page mounts with its
 * slot input as `IslandParams`. Their reads go to a scene (`packages/ui-scenes`) answering `fixtures`: the module is what
 * is under test, the services behind it have their own tests. The folder is found from the repository root vitest runs
 * in, because this DOM environment's `URL` is not one a file path can be read from.
 */
export const pluginSlots = (options: {
  readonly plugin: string
  /** The plugin's folder, from the repository root: `plugins/agent-loop`. */
  readonly folder: string
  readonly modules: ReadonlyArray<SlotModule>
  readonly fixtures: ReadonlyArray<SceneFixtureEntry>
  /** Answers a call `fixtures` leaves open, so a test sees which writes a body sent and in what order. */
  readonly call?: (operation: string) => SceneReply | undefined
  /** Answers every call instead of the scene: a real plugin's kernel, or a fake that records each input. */
  readonly invokeById?: (operation: string, input: Schema.Json) => Effect.Effect<unknown, unknown>
  /** Answers every subscription (`api.stream`): a real plugin's kernel, or a fake that records each input. */
  readonly streamById?: StreamById | undefined
}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const producer = definePlugin({
      id: options.plugin,
      version: '0.0.0',
      setup: Effect.succeed([
        contributeUi({
          plugin: options.plugin,
          entries: options.modules.map(entry => {
            const source = { _tag: 'Module' as const, path: entry.module }
            return entry.slot === undefined
              ? { _tag: 'PanelKind' as const, plugin: options.plugin, id: entry.id, title: entry.id, source }
              : { _tag: 'SlotItem' as const, plugin: options.plugin, slot: entry.slot, id: entry.id, title: entry.id, source }
          }),
        }),
      ]),
    })
    const kernel = yield* makeKernel([uiHostPlugin({ folders: { [options.plugin]: path.resolve(options.folder, 'ui') } }), producer])
    const entries = yield* kernel.invoke(uiContributions, {})
    const scene = yield* SceneKernel.make({ scene: `${options.plugin}-slots`, fixtures: options.fixtures, call: options.call })

    const hosted = pluginModules({
      entries,
      invoke: kernel.invoke,
      invokeById: options.invokeById ?? scene.client.invokeById,
      streamById: options.streamById,
    })
    /** Loads the slot item as the page does, and mounts the island it answered with on `params`. */
    const mount = (module: SlotModule, params: Readonly<Record<string, string>>) => hosted.mount(module.id, params)
    return { mount, events: hosted.events }
  })
