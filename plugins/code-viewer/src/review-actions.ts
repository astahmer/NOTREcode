import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * "See changes" on a review's card (`review.card.actions`): the card sits in the thread that owns the review, so the
 * item's `threadId` is the review's and opens that thread's change set in the code viewer.
 */
export const seeDiffAction = {
  _tag: 'SlotItem',
  plugin: 'code-viewer',
  slot: 'review.card.actions',
  id: 'code-viewer.see-diff',
  title: 'See changes',
  icon: 'diff',
  rank: 100,
  source: { _tag: 'Island', module: '@notrecode/code-viewer/ui/see-diff' },
} satisfies UiContribution
