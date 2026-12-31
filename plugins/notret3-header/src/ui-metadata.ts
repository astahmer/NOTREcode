import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The thread header's toggles, after the header's own items (rank 900): thread details (`page.context.toggle`), the
 * terminal drawer (`page.layout.bottom.toggle`) and the right panel (`page.sidebar.collapse` on the right side).
 */
export const headerToggles = {
  _tag: 'SlotItem',
  plugin: 'notret3-header',
  slot: 'thread.header',
  id: 'notret3-header.toggles',
  rank: 900,
  title: 'Panel toggles',
  source: { _tag: 'Island', module: '@notrecode/notret3-header/ui/toggles' },
} satisfies UiContribution
