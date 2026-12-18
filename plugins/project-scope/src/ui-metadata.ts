import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The project bubbles at the rail's top, above its launchers (`shell.rail-projects`, views-and-projects V2): All and one bubble per known
 * project; the phone's drawer draws the same item as a row (VP11). It reads `projects.list`, so it draws only while the threads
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

/**
 * The project's apps (VP8): the views that follow the project on its tint, the second 60 px column beside the rail
 * (`shell.rail-project-apps`), and the drawer's apps under the bubbles' row on a phone (VP11). It draws only while the
 * page scopes a project.
 */
export const projectApps = {
  _tag: 'SlotItem',
  plugin: 'project-scope',
  slot: 'shell.rail-project-apps',
  id: 'project-scope.apps',
  title: 'Project apps',
  requires: ['projects.list'],
  source: { _tag: 'Island', module: '@notrecode/project-scope/ui/apps' },
} satisfies UiContribution

/** The phone's project chip beside its drawer button (`shell.phone-lead`, VP11, VP12): the scoped project, or All. */
export const projectChip = {
  _tag: 'SlotItem',
  plugin: 'project-scope',
  slot: 'shell.phone-lead',
  id: 'project-scope.chip',
  title: 'Project',
  // After the shell's drawer button (100), as M1 draws it.
  rank: 200,
  requires: ['projects.list'],
  source: { _tag: 'Island', module: '@notrecode/project-scope/ui/chip' },
} satisfies UiContribution
