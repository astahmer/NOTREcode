import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Fleet panel (dshfiles' Hosts page, Tailscale's Machines list): every machine this coordinator knows, its status,
 * resources, weight, pause and note. `multiple: true`: two panels keep their own open row and join command.
 */
export const fleetHostsPanel = {
  _tag: 'PanelKind',
  plugin: 'fleet',
  id: 'fleet.machines',
  title: 'Fleet',
  category: 'system',
  description: 'The machines this server runs work on: status, resources, weight, pauses and notes.',
  icon: 'monitor',
  multiple: true,
  keywords: 'fleet machines machines workers enroll join pause weight',
  source: { _tag: 'Island', module: '@notrecode/fleet/ui/hosts-panel' },
} satisfies UiContribution

/** The status bar's `2/3 machines · 1 paused`, the way Tailscale's menu bar counts machines; a press opens the panel. */
export const fleetChip = {
  _tag: 'SlotItem',
  plugin: 'fleet',
  slot: 'statusbar.items',
  id: 'fleet.count',
  title: 'Fleet machines',
  icon: 'monitor',
  source: { _tag: 'Island', module: '@notrecode/fleet/ui/fleet-chip' },
} satisfies UiContribution
