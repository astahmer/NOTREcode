import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * "Since you left" among the rows Status opens (plans/work/web-thread-ux.md RM-10): what happened after the line the
 * timeline draws where the reader stopped. It has no `ThreadBand`: the line in the messages already says it is there.
 * First of the rows, above what the turn does now (100).
 */
export const sinceYouLeftRow = {
  _tag: 'SlotItem',
  plugin: 'catch-up',
  slot: 'thread.composer.dock',
  id: 'catch-up.bar',
  rank: 50,
  folds: true,
  title: 'Since you left',
  source: { _tag: 'Island', module: '@notrecode/catch-up/ui/bar' },
} satisfies UiContribution
