import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Checkpoints: one list per thread, read from the panel’s `threadId`, so two threads’ panels stay apart. */
export const checkpointsPanel = {
  _tag: 'PanelKind',
  plugin: 'checkpoints',
  id: 'checkpoints',
  title: 'Checkpoints',
  category: 'code',
  icon: 'history',
  multiple: true,
  params: ['threadId'],
  description: 'The points this thread can rewind to, and what changed since each.',
  source: { _tag: 'Island', module: '@notrecode/checkpoints/ui/checkpoints' },
} satisfies UiContribution
