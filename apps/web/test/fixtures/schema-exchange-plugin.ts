import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Path } from 'effect'

const plugin = 'schema-exchange'

/** A status item whose module hands schemas, values and refusals to the page and takes the page's (`ui/exchange.js`). */
export default definePlugin({
  id: plugin,
  version: '1.0.0',
  setup: Effect.gen(function* () {
    const path = yield* Path.Path

    return [
      yield* serveUiFolder({ plugin, root: path.resolve(import.meta.dirname, 'schema-exchange') }),
      contributeUi({
        plugin,
        entries: [
          { _tag: 'SlotItem', plugin, slot: 'statusbar.items', id: `${plugin}.status`, title: 'Schemas', source: { _tag: 'Module', path: 'ui/exchange.js' } },
        ],
      }),
    ]
  }),
})
