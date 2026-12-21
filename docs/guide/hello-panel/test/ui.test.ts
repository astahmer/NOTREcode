import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { createRegistry, slotItemKey } from '@notrecode/docklayout'
import { uiModule } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { PluginUi } from '@notrecode/docklayout/sources'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Schema } from 'effect'
import { loadPluginModuleEffectUi } from '@notrecode/web-plugin/module'
import scratchpad from '../src/plugin.ts'

/**
 * The guide's worked UI example on the plugin UI API (docs/guide/plugin-author.md §4b): the page hands each body
 * Effect UI's namespaces and draws the component it answers with — one per open instance of the panel kind, one in the
 * slot for the status item. The bodies are read over `ui.module` from the example's own `ui/` folder, the same channel
 * the page uses, and loaded through the page's registry, so a guide whose bodies stop answering `{ component, events }`
 * fails here rather than only in its prose.
 *
 * A body that answers anything else is refused by the loader, so reaching the host call is what proves the shape;
 * drawing them is the browser's job (`apps/web/test/workbench.system.test.ts`). Mounting them here would need
 * happy-dom, and this package does not depend on it.
 */

describe('the guide’s scratchpad plugin on the plugin UI API', () => {
  it.live(
    'declares both bodies as modules, serves them, and the page loads each one as an Effect UI body',
    () => {
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-hello-panel-' })
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const entries = yield* kernel.invoke(uiContributions, {})
          assert.deepStrictEqual(
            entries.filter(entry => entry.plugin === 'scratchpad').map(entry => [entry.id, 'source' in entry ? entry.source : null]),
            [
              ['scratchpad.note', { _tag: 'Module', path: 'ui/note.js' }],
              ['scratchpad.status', { _tag: 'Module', path: 'ui/status.js' }],
            ],
            'both bodies are modules, so the page hands them Effect UI',
          )
          for (const path of ['ui/note.js', 'ui/status.js']) {
            const served = yield* kernel.invoke(uiModule, { plugin: 'scratchpad', path })
            assert.include(served.source, 'export default api')
          }

          // What the web shell does with them (apps/web/src/web/shell/plugin-contributions.ts), without the browser.
          const registry: Parameters<typeof PluginUi.registerContributions<never>>[0]['registry'] = createRegistry()
          PluginUi.registerContributions({
            registry,
            entries,
            invoke: (operation, input) => kernel.invoke(operation, input),
            effectUi: { load: loadPluginModuleEffectUi },
          })
          const load = (key: string) => Effect.promise(() => registry.load(key))

          // The panel kind: the layout keeps one body per entry and opens as many instances as the user asks for, each
          // drawing its own child from the same component. The slot item: a child wherever the shell places
          // `statusbar.items`.
          const note = yield* load('scratchpad.note')
          const status = yield* load(slotItemKey({ slot: 'statusbar.items', id: 'scratchpad.status' }))
          // Each body is an Effect UI component with its events schema, which is exactly what the page draws: the loader
          // refuses a module that answers anything else, so reaching this point is the expected shape.
          for (const [id, body] of [
            ['scratchpad.note', note],
            ['scratchpad.status', status],
          ] as const) {
            assert.isDefined(body, `${id} loads as a body the layout keeps`)
            assert.strictEqual(typeof body?.component, 'function', `${id} draws a component`)
            assert.isTrue(Schema.isSchema(body?.events), `${id} carries its events schema`)
          }
        }).pipe(
          Effect.provide(
            local({ project: null, pluginLoad: 'off', plugins: [scratchpad] }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))),
            ),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    },
    // A runtime boot with every built-in (SQLite migrations included): seconds on a loaded machine.
    30_000,
  )
})
