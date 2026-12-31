import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Host panel: this machine's CPU, memory, load, disk and network with their history, what notrecode causes on it, and
 * every process with its notrecode owner, as Activity Monitor, btop and Stats show a machine
 * (`plugins/host-monitor/README.md`). Installation-wide, so it opens with or without a thread.
 */
export const hostPanel = {
  _tag: 'PanelKind',
  plugin: 'host-monitor',
  id: 'host',
  title: 'Machine',
  category: 'system',
  description: 'This machine’s CPU, memory, disk and network, and what notrecode runs on it.',
  icon: 'activity',
  multiple: false,
  keywords: 'performance cpu memory ram load disk network processes activity monitor top htop btop kill',
  source: { _tag: 'Island', module: '@notrecode/host-monitor/ui/host' },
} satisfies UiContribution

/**
 * This machine in the status bar, one item per reading (Stats' and iStat Menus' menu bar items): CPU %, memory used and
 * free disk. Offered hidden: each reads `machine.metrics` every five seconds, so a person adds the ones they want from the
 * status bar's items popover. A press opens the Host panel.
 */
const statusItem = (metric: 'cpu' | 'memory' | 'disk', title: string, rank: number, icon: string) =>
  ({
    _tag: 'SlotItem',
    plugin: 'host-monitor',
    slot: 'statusbar.items',
    id: `host-monitor.${metric}`,
    title,
    icon,
    rank,
    hiddenByDefault: true,
    source: { _tag: 'Island', module: `@notrecode/host-monitor/ui/status-${metric}` },
  }) satisfies UiContribution

export const hostStatusItems = [
  statusItem('cpu', 'CPU', 900, 'activity'),
  statusItem('memory', 'Memory', 910, 'layers'),
  statusItem('disk', 'Free disk', 920, 'database'),
]

export const hostMonitorUi = [hostPanel, ...hostStatusItems] satisfies ReadonlyArray<UiContribution>
