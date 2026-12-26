// Kept in the boot chunk: the plugin contracts below need it on every load, and alone it was one more chunk to fetch.
import '@notrecode/runtime-contracts/settings-category'
import { encodedOperation } from '@notrecode/transport/client'
import { Effect } from 'effect'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { pageDialogs } from '@notrecode/web-plugin/dialog'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { loadPluginModuleEffectUi } from '@notrecode/web-plugin/module'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { KernelClient } from '../kernel-client.ts'
import { toasts } from '@notrecode/web-plugin/toast'
import { viewer } from '@notrecode/web-plugin/viewer'
import type { ShellRegistry } from './shell-layout.ts'
import { ViewTables } from '../view-tables.ts'
import type { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'

/**
 * The plugins' UI on the shell's registry: what `ui.contributions` lists is registered through docklayout's `sources`,
 * replacing what an earlier connection registered; a plugin's launchers (the backlog's Board) are its own command items
 * here, so a plugin that is off draws none. The loaded plugin ids come back too, for the palette's plugin views.
 */

/** What a generation says about its plugins: an entry of a plugin whose version moved is registered again. */
interface PluginVersions {
  readonly plugins: ReadonlyArray<{ readonly id: string; readonly version: string }>
}

const importModules = () =>
  Promise.all([import('@notrecode/runtime-contracts/ui-contribution'), import('@notrecode/runtime-contracts/ui'), import('@notrecode/docklayout/sources')])

// Fetched while the socket connects, not once it has: the first load waited on these chunks after connecting. A failed
// fetch is asked again by the next load.
let modules = importModules()
modules.catch(() => undefined)
const loaded = () => modules.catch(() => (modules = importModules()))

/**
 * Resolves once those chunks are in, so whoever started the warm-up can wait for it: a load nothing waits for goes on
 * after the page that started it is gone, and its requests answer to an environment that is no longer there.
 */
export const pluginUiChunksLoaded = () => loaded()

/**
 * What each plugin's sandboxed frame may call. Only a frame is filtered by it, and `plugins.list` is the page's largest
 * start-up answer after the contributions, so a page no plugin gives a frame never reads it.
 */
const frameGrants = Effect.fn('frame grants read')(function* (entries: ReadonlyArray<UiContribution>) {
  if (!entries.some(entry => 'source' in entry && entry.source?._tag === 'Frame')) return {}
  const client = yield* KernelClient
  const [{ pluginsList }, { PluginUi }] = yield* loadChunk(() => Promise.all([import('@notrecode/plugin-manager/contracts'), loaded().then(all => all[2])]))
  // A guest may not read it: its frames then call nothing, as the server would refuse them.
  const plugins = yield* client.invoke(pluginsList, { onboarding: false }).pipe(Effect.orElseSucceed(() => []))

  return PluginUi.grantTable(plugins)
})

export const makePluginContributions = (registry: ShellRegistry) => {
  return (generation: PluginVersions) =>
    Effect.gen(function* () {
      const client = yield* KernelClient
      const [{ uiContributions }, { uiOperations }, { PluginUi }] = yield* loadChunk(loaded)
      const [entries, operations] = yield* Effect.all(
        [client.invoke(uiContributions, { evaluated: false }), client.invoke(uiOperations, {}).pipe(Effect.orElseSucceed(() => ({ operations: [] })))],
        {
          concurrency: 'unbounded',
        },
      )

      const grants = yield* frameGrants(entries)

      // The generation the welcome frame carries names what is loaded. A guest is offered no plugin's own rows.
      const enabled = viewer.guest() ? [] : generation.plugins.map(plugin => plugin.id)
      // What a slot item that reads an operation may draw on: a control whose list plugin is off leaves its field to the
      // generic control (golden rule 1), and one whose plugin is on loads as the page's plugin UI does.
      pageOperations.provide(new Set(operations.operations))
      PluginUi.syncContributions({
        registry,
        versions: generation.plugins,
        entries,
        // The specifier lookup and the not-exposed wrapper load with the first island opened, not with the page.
        // The generated specifier table (`web/plugin-islands.gen.ts`) is a chunk of its own, fetched with the first plugin
        // island a page opens, through `ViewTables` so a newer build's table replaces it without a reload.
        island: entry => {
          ViewTables.drewPlugin(entry)
          return ViewTables.plugins().then(loaders => import('./plugin-island.ts').then(module => module.pluginIsland({ entry, loaders, registry })))
        },
        // A prebuilt island (a plugin the page does not bundle) reads the page's own modules: the table loads with the first one.
        lend: () => import('./lend-modules.ts').then(module => module.lendPageModules()),
        effectUi: { load: loadPluginModuleEffectUi },
        invoke: client.invoke,
        invokeById: client.invokeById,
        // `api.stream`: the page's one stream channel, by id (a module holds no contract), resumed and shared like the shell's.
        streamById: (operation, input) => client.stream(encodedOperation(operation, 'subscription'), input),
        icons: name => (isMask(name) ? iconMasks[name] : undefined),
        grants,
        // `api.toast`: the thread list draws the page's one toast, from this same store.
        toast: toasts.show,
        // `api.dialog` and a frame's `notre.ask`: the page's one dialog, in the asking plugin's name.
        dialogs: pageDialogs,
      })
      return { entries: entries.length, enabled }
    })
}
