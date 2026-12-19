import { assert } from '@effect/vitest'
import { createRegistry, type Invoke, slotItemKey } from '@notrecode/docklayout'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { PluginUi } from '@notrecode/docklayout/sources'
import { IslandParams } from '@notrecode/web-plugin'
import { Effect, Layer, type Schema, type Stream } from 'effect'
import { mountIsland } from '../../src/web/effect-ui/island.ts'
import { loadPluginModuleEffectUi } from '@notrecode/web-plugin/module'
import '@notrecode/web-plugin/testing-popover-api'

/** A call by operation id with encoded JSON, as the page sends it over the transport. */
type InvokeById = (operation: string, input: Schema.Json) => Effect.Effect<unknown, unknown>

/** A subscription by operation id with encoded JSON, as the page follows one over the transport. */
export type StreamById = (operation: string, input: Schema.Json) => Stream.Stream<unknown, unknown>

/**
 * A plugin's `ui.contributions` entries hosted as the page hosts them: each `Module` read through `ui.module` from
 * `invoke`, loaded on the plugin UI API with the page's own Effect UI, and mounted as an island on its params. The
 * module's calls go to `invokeById` and its subscriptions to `streamById` (a scene, a fake or a real kernel, as the
 * transport's path); without `streamById` the module's `api.stream` refuses, as on a page that cannot stream.
 */
export const pluginModules = (options: {
  readonly entries: ReadonlyArray<UiContribution>
  readonly invoke: Invoke
  readonly invokeById: InvokeById
  readonly streamById?: StreamById | undefined
}) => {
  const registry = createRegistry<IslandParams>()
  PluginUi.registerContributions({
    registry,
    entries: options.entries,
    invoke: options.invoke,
    invokeById: options.invokeById,
    streamById: options.streamById,
    effectUi: { load: loadPluginModuleEffectUi },
  })
  const keyOf = (id: string) => {
    const entry = options.entries.find(candidate => candidate.id === id)
    assert.isDefined(entry, `${id} is contributed`)
    return entry?._tag === 'SlotItem' ? slotItemKey(entry) : id
  }
  /** Every event a mounted island emitted (`IslandEvents.OpenPanel`, …), oldest first, as the page's host receives them. */
  const events: Array<unknown> = []
  /** Loads the entry's body as the page does, and mounts the island it answered with on `params`; resolves its element. */
  const mount = (id: string, params: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const island = yield* Effect.promise(() => registry.load(keyOf(id)))
      assert.isDefined(island, `${id} answered with an Effect UI island`)
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      if (island === undefined) return element
      yield* mountIsland({
        component: island.component,
        events: island.events,
        props: {},
        element,
        layer: Layer.succeed(IslandParams, IslandParams.of(params)),
        onEvent: event => {
          events.push(event)
        },
      })

      return element
    })
  return { mount, events }
}
