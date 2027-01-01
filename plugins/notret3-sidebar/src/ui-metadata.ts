import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The sidebar panel: one instance, placed in the left dock by the NOTREt3 layout preset (`web.layoutPresets`). It
 * follows no project: like t3code's, it lists every project's threads with the project named on each row.
 */
export const sidebarPanel = {
  _tag: 'PanelKind',
  plugin: 'notret3-sidebar',
  id: 'notret3-sidebar.threads',
  title: 'Sidebar',
  category: 'agents',
  description: 'Every thread in two lines: project and status, then the title and where it runs.',
  icon: 'threads',
  multiple: false,
  keywords: 'threads sidebar t3code snoozed settled',
  source: { _tag: 'Island', module: '@notrecode/notret3-sidebar/ui/sidebar' },
} satisfies UiContribution

/**
 * t3code's icon foot under the sidebar, on a wide page: after Settings, Pull requests and Usage where NOTREcode has
 * those pages. Its issue and What's new buttons have no page here. Ranks sit after the shell's Settings.
 */
export const pullRequestsFoot = {
  _tag: 'SlotItem',
  plugin: 'notret3-sidebar',
  slot: 'shell.rail-foot',
  id: 'pull-requests',
  title: 'Pull requests',
  icon: 'pullRequest',
  rank: 150,
  // A page the read is refused to (a guest's) has no button for it either.
  requires: ['vcs.pullRequest.list'],
  source: { _tag: 'Command', command: 'page.panel.open', input: { kind: 'pull-requests' } },
} satisfies UiContribution

export const usageFoot = {
  _tag: 'SlotItem',
  plugin: 'notret3-sidebar',
  slot: 'shell.rail-foot',
  id: 'usage',
  title: 'Usage',
  icon: 'chart',
  rank: 160,
  requires: ['usage.dashboard'],
  source: { _tag: 'Command', command: 'page.panel.open', input: { kind: 'usage' } },
} satisfies UiContribution
