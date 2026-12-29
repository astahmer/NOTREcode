import { definePlugin } from '@notrecode/kernel/plugin'
import { sharePanel, sharedPanelsCheck, sharedPanelsKinds } from '@notrecode/runtime-contracts/shared-panels'
import { contributeUi, uiModule } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { Effect, Path, Schema } from 'effect'

/**
 * The operations `sharePanel`, `contributeUi` and `serveUiFolder` contribute to without defining them. Each returns a
 * `whenLoaded`, which an isolated plugin can only match against an operation it knows (`isolate-runner.ts`).
 */
export const contracts = [sharedPanelsKinds, sharedPanelsCheck, uiContributions, uiModule]

/** The whole server side. It names nothing of the plugin `shared-panels`, and loads without it. */
export default definePlugin({
  id: 'counter',
  version: '1.0.0',
  operations: [],
  setup: Effect.gen(function* () {
    const path = yield* Path.Path

    return [
      // The one declaration that shares the panel.
      ...sharePanel({ kind: 'counter', plugin: 'counter', value: Schema.Int }),
      yield* serveUiFolder({ plugin: 'counter', root: path.resolve(import.meta.dirname, '..') }),
      contributeUi({
        plugin: 'counter',
        entries: [
          {
            _tag: 'PanelKind',
            plugin: 'counter',
            id: 'counter',
            title: 'Seats to book',
            icon: 'panel',
            // Opened from a thread, the panel is given that thread. Nobody fills `copy`, so one thread may have two counters open.
            params: ['threadId', 'copy'],
            instanceKey: 'copy',
            opensIn: 'beside',
            source: { _tag: 'Island', module: 'counter/ui/panel', path: 'ui/panel.js', style: 'ui/panel.css' },
          },
        ],
      }),
    ]
  }),
})
