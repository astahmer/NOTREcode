import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The project bubbles under the rail's `+` (`shell.rail-projects`, views-and-projects V2): All and one bubble per known
 * project, then the lit project's views that follow it. It reads `projects.list`, so it draws only while the threads
 * plugin serves it; nothing drawn, the page writes no scoped project and every view keeps its own picker.
 */
export const projectBubbles = {
  _tag: 'SlotItem',
  plugin: 'project-scope',
  slot: 'shell.rail-projects',
  id: 'project-scope.bubbles',
  title: 'Projects',
  requires: ['projects.list'],
  source: { _tag: 'Island', module: '@notrecode/project-scope/ui/bubbles' },
} satisfies UiContribution
