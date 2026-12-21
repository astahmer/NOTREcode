// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { createRegistry } from '@notrecode/docklayout'
import { Bodies } from '@notrecode/docklayout/ui/body'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { PluginUi } from '@notrecode/docklayout/sources'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { IslandParams } from '@notrecode/web-plugin'
import { mountIsland } from '../src/web/effect-ui/island.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { appeared } from './fixtures/appeared.ts'
import { loadPluginModuleEffectUi } from '@notrecode/web-plugin/module'

const effectUi = { load: loadPluginModuleEffectUi }

/**
 * The plugin UI API (docs/guide/plugin-author.md §4b): a module served from a plugin's real `ui/` folder over a real
 * kernel draws an Effect UI component the page draws as a child.
 *
 * The module really draws with `@effect/ui`: it builds its component with `api.html` and its events with `api.ui`, and
 * fails on the first missing field, so the namespaces cannot be absent without this test failing.
 */

const graphModule = `export default api => {
  const Events = api.ui.UiSchema.TaggedEnum({
    OpenPanel: { kind: api.Schema.String, params: api.Schema.Record(api.Schema.String, api.Schema.Json) },
  })
  const Message = api.ui.UiSchema.TaggedEnum({ Pressed: {} })
  const View = api.html.Html.component({ name: 'GraphView', model: api.Schema.Null, message: Message, events: Events }).make({
    init: () => null,
    update: { Pressed: $ => $.emit(Events.OpenPanel({ kind: 'thread', params: { threadId: 't1' } })) },
    view: h => h.button.on('click', Message.Pressed()).children('Open'),
  })
  return { component: View, events: Events }
}
`

/** A module written for the old plugin UI API: it asks the page for `api.hosted`, which the page does not offer. */
const oldModule = `export default api => api.hosted({ init: () => ({ count: 0 }), update: state => ({ model: state }), render: () => null })
`

const services = Layer.provideMerge(temporaryDatabase('plugin-module.db'), NodeServices.layer)

describe('plugin UI API', () => {
  it.effect('hosts a module as an island whose events reach the layout as panel requests', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'view.js'), graphModule)
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.view', title: 'Graph', source: { _tag: 'Module', path: 'ui/view.js' } }],
          }),
        ]),
      })
      const kernel = yield* makeKernel([uiHostPlugin({ folders: { graph: path.join(root, 'ui') } }), graph])
      const entries = yield* kernel.invoke(uiContributions, {})
      const registry = createRegistry<IslandParams>()
      PluginUi.registerContributions({ registry, entries, invoke: kernel.invoke, effectUi })

      const island = yield* Effect.promise(() => registry.load('graph.view'))
      assert.isDefined(island, 'the module loads as a body the layout keeps')
      if (island === undefined) return
      // What the component emits reaches the layout as the panel request the page's own islands send.
      assert.deepStrictEqual(Bodies.panelRequestOf(island, { _tag: 'OpenPanel', kind: 'thread', params: { threadId: 't1' } }), {
        kind: 'thread',
        params: { threadId: 't1' },
      })
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.effect('hands a slot module its input through api.params, as text', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui'), { recursive: true })
      // A slot body that draws the thread its slot names: the input is read in a Command, through the page's own tag.
      yield* fs.writeFileString(
        path.join(root, 'ui', 'slot.js'),
        `export default api => {
  const Message = api.ui.UiSchema.TaggedEnum({ Read: { threadId: api.Schema.String } })
  const Events = api.ui.UiSchema.TaggedEnum({})
  class ReadInput extends api.ui.Command.Service()('slot/ReadInput', { args: {}, success: Message }) {}
  const Slot = api.html.Html.component({ name: 'Slot', model: api.Schema.String, message: Message, events: Events }).make({
    init: $ => $.set('').run(ReadInput.make()),
    update: { Read: ($, { threadId }) => $.set(threadId) },
    view: (h, threadId) => h.p.attr('data-slot-thread', threadId).children(threadId),
  })
  const layer = ReadInput.toLayer(api.Effect.succeed(() => api.params.useSync(params => Message.Read({ threadId: params.threadId ?? '' }))))
  return { component: Slot.pipe(api.ui.Component.provide([layer])), events: Events }
}
`,
      )
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [
              {
                _tag: 'SlotItem',
                plugin: 'graph',
                slot: 'timeline.turn.footer',
                id: 'graph.footer',
                title: 'Footer',
                source: { _tag: 'Module', path: 'ui/slot.js' },
              },
            ],
          }),
        ]),
      })
      const kernel = yield* makeKernel([uiHostPlugin({ folders: { graph: path.join(root, 'ui') } }), graph])
      const entries = yield* kernel.invoke(uiContributions, {})
      const registry = createRegistry<IslandParams>()
      PluginUi.registerContributions({ registry, entries, invoke: kernel.invoke, effectUi })
      const island = yield* Effect.promise(() => registry.load('slot:timeline.turn.footer/graph.footer'))
      assert.isDefined(island, 'the slot module answered with an island')
      if (island === undefined) return
      const element = document.createElement('div')
      document.body.append(element)
      // The module calls nothing over the connection: an empty scene answers no operation, so a stray call would fail.
      const scene = yield* SceneKernel.make({ scene: 'plugin-module-params', fixtures: [] })
      yield* mountIsland({
        component: island.component,
        events: island.events,
        props: {},
        element,
        layer: Layer.mergeAll(Layer.succeed(IslandParams, IslandParams.of({ threadId: 't-42' })), Layer.succeed(KernelClient, KernelClient.of(scene.client))),
        onEvent: () => undefined,
      })
      assert.strictEqual((yield* appeared(element, '[data-slot-thread="t-42"]')).textContent, 't-42')
      element.remove()
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.effect('refuses a module that answers api.hosted (the old API) with the clear error, keeping its cause', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'old.js'), oldModule)
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.old', title: 'Old', source: { _tag: 'Module', path: 'ui/old.js' } }],
          }),
        ]),
      })
      const kernel = yield* makeKernel([uiHostPlugin({ folders: { graph: path.join(root, 'ui') } }), graph])
      const entries = yield* kernel.invoke(uiContributions, {})
      const registry = createRegistry<IslandParams>()
      PluginUi.registerContributions({ registry, entries, invoke: kernel.invoke, effectUi })
      const refusal = yield* Effect.promise(() =>
        registry.load('graph.old').then(
          () => undefined,
          (error: unknown) => error,
        ),
      )
      assert.instanceOf(refusal, Error)
      if (!(refusal instanceof Error)) return
      assert.strictEqual(
        refusal.message,
        "The plugin graph's UI module graph/ui/old.js did not load: its default export must be a function that returns { component, events } (an Effect UI component and its events schema), see docs/guide/plugin-author.md §4b; then rebuild the plugin.",
      )
      assert.instanceOf(refusal.cause, TypeError, 'the failure of the module itself stays the cause')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it("loads Effect UI's namespaces lazily", async () => {
    const namespaces = await loadPluginModuleEffectUi()
    assert.strictEqual(typeof namespaces.ui.UiSchema.TaggedEnum, 'function')
    assert.strictEqual(typeof namespaces.html.Html.component, 'function')
  })
})
