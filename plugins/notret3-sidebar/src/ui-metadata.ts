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
