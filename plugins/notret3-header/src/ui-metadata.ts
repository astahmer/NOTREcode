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

/**
 * t3code's thread details card in the thread's context region. The pack hides the column's own item (`core:context`) and
 * sets `web.contextPlacement: card`, so this card floats over the thread's top right; elsewhere it stacks above the cards.
 */
export const threadDetails = {
  _tag: 'SlotItem',
  plugin: 'notret3-header',
  slot: 'thread.context',
  id: 'notret3-header.details',
  rank: 100,
  title: 'Thread details',
  source: { _tag: 'Island', module: '@notrecode/notret3-header/ui/details' },
} satisfies UiContribution

/** t3code's phone header button that opens the thread sidebar, before the back button and the crumb (rank 50). */
export const headerDrawer = {
  _tag: 'SlotItem',
  plugin: 'notret3-header',
  slot: 'thread.header',
  id: 'notret3-header.drawer',
  rank: 50,
  title: 'Sidebar',
  source: { _tag: 'Island', module: '@notrecode/notret3-header/ui/drawer' },
} satisfies UiContribution
