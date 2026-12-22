import { encodedOperation } from '@notrecode/transport/client'
import { Effect } from 'effect'
import { pageDialogs } from '@notrecode/web-plugin/dialog'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { loadPluginModuleEffectUi } from '@notrecode/web-plugin/module'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { KernelClient } from '../kernel-client.ts'
import { toasts } from '@notrecode/web-plugin/toast'
import type { ShellRegistry } from './shell-layout.ts'
import { ViewTables } from '../view-tables.ts'

/**
 * The plugins' UI on the shell's registry: what `ui.contributions` lists is registered through docklayout's `sources`,
 * replacing what an earlier connection registered; a plugin's launchers (the backlog's Board) are its own command items
 * here, so a plugin that is off draws none. The enabled plugin ids come back too, for the palette's plugin views.
 */

/** What a generation says about its plugins: an entry of a plugin whose version moved is registered again. */
interface PluginVersions {
  readonly plugins: ReadonlyArray<{ readonly id: string; readonly version: string }>
}

const importModules = () =>
  Promise.all([
    import('@notrecode/runtime-contracts/ui-contribution'),
    import('@notrecode/runtime-contracts/ui'),
    import('@notrecode/plugin-manager/contracts'),
    import('@notrecode/docklayout/sources'),
  ])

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

export const makePluginContributions = (registry: ShellRegistry) => {
  return (generation: PluginVersions) =>
    Effect.gen(function* () {
      const client = yield* KernelClient
      const [{ uiContributions }, { uiOperations }, { pluginsList }, { PluginUi }] = yield* Effect.promise(loaded)
      // The page needs each plugin's status and grants, not its setup checks: those are Settings' to run. A guest may
      // not read `plugins.list`, so the loaded operation ids come from `ui.operations` there.
      const [entries, plugins, operations] = yield* Effect.all(
        [
          client.invoke(uiContributions, {}),
          client.invoke(pluginsList, { onboarding: false }).pipe(Effect.orElseSucceed(() => [])),
          client.invoke(uiOperations, {}).pipe(Effect.orElseSucceed(() => ({ operations: [] }))),
        ],
        {
          concurrency: 'unbounded',
        },
      )

      const enabled = plugins.flatMap(plugin => (plugin.status === 'enabled' ? [plugin.id] : []))
      // What a slot item that reads an operation may draw on: a control whose list plugin is off leaves its field to the
      // generic control (golden rule 1), and one whose plugin is on loads as the page's plugin UI does.
      pageOperations.provide(new Set([...plugins.filter(plugin => plugin.status === 'enabled').flatMap(plugin => plugin.exposes), ...operations.operations]))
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
        grants: PluginUi.grantTable(plugins),
        // `api.toast`: the thread list draws the page's one toast, from this same store.
        toast: toasts.show,
        // `api.dialog` and a frame's `notre.ask`: the page's one dialog, in the asking plugin's name.
        dialogs: pageDialogs,
      })
      return { entries: entries.length, enabled }
    })
}
