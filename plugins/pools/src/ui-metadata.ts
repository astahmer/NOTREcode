import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Pools panel as data, in the shape `ui.contributions` lists: the palette, the layout and the TUI reach it without
 * loading a view. Typed by the layout's own contract (`satisfies`, a type-only import), so a field the contract gains or
 * renames is a type error here instead of a panel that silently draws nothing.
 *
 * `multiple: true`: two Pools panels are two independent views (their own pool, their own question about a Withdraw),
 * which is what a second panel of one kind means (writing plugins, rule 7).
 */

/** The pools panel: its own `./ui/pools` export, loaded when a panel first draws it. */
export const poolsPanel = {
  _tag: 'PanelKind',
  plugin: 'pools',
  id: 'pools',
  title: 'Pools',
  category: 'system',
  description: 'Accounts shared between installations, their leases and ledger.',
  icon: 'database',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/pools/ui/pools' },
} satisfies UiContribution
