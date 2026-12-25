import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeServerClientsPlugin } from '@notrecode/server-clients'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer } from 'effect'
import { clientsChip, clientsPanel } from '../src/ui-metadata.ts'

/**
 * The `server-clients` web surface the plugin contributes: the status-bar chip (`statusbar.items`) and the Clients
 * panel, both Effect UI islands (drawn in `clients-chip.effect.test.ts` and `clients-panel.effect.test.ts`).
 */

const database = Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)

/** `ui.contributions` with no entries: the base every plugin's `contributeUi` adds to. */
const uiBase = definePlugin({
  id: 'ui-base',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('server clients web surface', () => {
  it.live('contributes the chip to statusbar.items and a Clients panel kind that can repeat, both as islands', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiBase, makeServerClientsPlugin()])
      const entries = (yield* kernel.invoke(uiContributions, {})).filter(entry => entry.plugin === 'server-clients')
      assert.deepStrictEqual(
        entries.map(entry => entry.id),
        [clientsChip.id, clientsPanel.id],
      )
      for (const entry of entries)
        assert.deepNestedInclude(entry, { 'source._tag': 'Island' }, `${entry.id} is an Effect UI island the page bundles, not a served file`)
      const panel = entries.find(entry => entry._tag === 'PanelKind')
      assert.strictEqual(panel?._tag === 'PanelKind' ? panel.multiple : undefined, true)
      // The rail counts the unread "new device" notices the server already sends the owner's inbox, like Tailscale's
      // admin flags a machine nobody approved yet; opening the panel marks them read (clients-panel.effect.test.ts).
      assert.deepStrictEqual(panel?._tag === 'PanelKind' ? panel.badge : undefined, {
        operation: 'inbox.list',
        input: { kind: 'server-clients.new', limit: 100 },
        field: 'items',
        watch: 'inbox.changes',
        watchSnapshot: false,
        watchOnly: { kind: 'server-clients.new' },
        tone: 'accent',
      })
    }).pipe(Effect.provide(database)),
  )

  it.live('contributes nothing to the page with its panel turned off', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiBase, makeServerClientsPlugin({ panel: false })])
      const entries = yield* kernel.invoke(uiContributions, {})
      assert.deepStrictEqual(
        entries.filter(entry => entry.plugin === 'server-clients'),
        [],
      )
    }).pipe(Effect.provide(database)),
  )
})
