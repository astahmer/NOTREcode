import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The status-bar chip: "2 remote clients · 1 turn running" while someone else is connected or a turn runs, nothing
 * otherwise. It is the phone's read of the Clients panel, and hides itself when the caller lacks @admin or this process
 * serves no server, so the status bar never shows an error.
 */
export const clientsChip = {
  _tag: 'SlotItem',
  plugin: 'server-clients',
  slot: 'statusbar.items',
  id: 'server-clients.remote',
  title: 'Connected clients',
  source: { _tag: 'Island', module: '@notrecode/server-clients/ui/clients-chip' },
} satisfies UiContribution

/**
 * The Clients panel: who is connected to this server and who was, one row per device. `multiple: true`: two panels keep
 * their own expanded rows and confirms (writing plugins, rule 7).
 */
export const clientsPanel = {
  _tag: 'PanelKind',
  plugin: 'server-clients',
  id: 'server-clients.clients',
  title: 'Clients',
  category: 'system',
  description: 'Who is connected to this server, and what each runs.',
  icon: 'link',
  multiple: true,
  // A machine this installation never met: the unread inbox notices the server already sends the owner.
  badge: {
    operation: 'inbox.list',
    input: { kind: 'server-clients.new', limit: 100 },
    field: 'items',
    watch: 'inbox.changes',
    watchSnapshot: false,
    watchOnly: { kind: 'server-clients.new' },
    tone: 'accent',
  },
  source: { _tag: 'Island', module: '@notrecode/server-clients/ui/clients-panel' },
} satisfies UiContribution
