import { contributeUi, uiModule } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Path } from 'effect'

/**
 * A plugin that adds UI and nothing else: a `scratchpad.note` panel kind (open it from any group's menu, as many
 * times as you like, each with its own text) and a `statusbar.items` entry. Both are prebuilt modules in `ui/`,
 * served from this folder by `serveUiFolder`; the web app needs no change to show them. Each body draws an Effect UI
 * component through the plugin UI API, and the page mounts it as an island.
 */
/**
 * The operations this plugin contributes to, exported so an isolated install (the default for an installed plugin) can
 * match its `whenLoaded` contributions: an isolated plugin knows only the operations its entry exports as `contracts`
 * and the ones it serves itself.
 */
export const contracts = [uiContributions, uiModule]

export default definePlugin({
  id: 'scratchpad',
  version: '1.0.0',
  setup: Effect.gen(function* () {
    const path = yield* Path.Path

    const root = path.resolve(import.meta.dirname, '..')
    return [
      yield* serveUiFolder({ plugin: 'scratchpad', root }),
      contributeUi({
        plugin: 'scratchpad',
        entries: [
          {
            _tag: 'PanelKind',
            plugin: 'scratchpad',
            id: 'scratchpad.note',
            title: 'Scratchpad',
            icon: 'panel',
            source: { _tag: 'Module', path: 'ui/note.js' },
          },
          {
            _tag: 'SlotItem',
            plugin: 'scratchpad',
            slot: 'statusbar.items',
            id: 'scratchpad.status',
            title: 'Scratchpad',
            source: { _tag: 'Module', path: 'ui/status.js' },
          },
        ],
      }),
    ]
  }),
})
