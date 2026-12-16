import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Tasks panel: one for the installation, drawn by the plugin's `./ui/tasks` island, which reads through
 * `tasks.list` and `tasks.get` and nothing else.
 */
export const tasksPanel = {
  _tag: 'PanelKind',
  plugin: 'task-collab',
  id: 'task-collab.tasks',
  title: 'Tasks',
  category: 'work',
  description: 'Backlog items published for other installations.',
  icon: 'listChecks',
  multiple: false,
  source: { _tag: 'Island', module: '@notrecode/task-collab/ui/tasks' },
} satisfies UiContribution
