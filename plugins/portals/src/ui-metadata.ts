import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Portals: one list per thread, read from the panel’s `threadId`, so two threads’ panels stay apart. */
export const portalsPanel = {
  _tag: 'PanelKind',
  plugin: 'portals',
  id: 'portals',
  title: 'Portals',
  category: 'people',
  icon: 'expand',
  multiple: true,
  params: ['threadId'],
  description: 'The ports this thread exposes, and who can open them.',
  source: { _tag: 'Island', module: '@notrecode/portals/ui/portals' },
} satisfies UiContribution

/** The status bar's count of the focused thread's open portals: nothing for a thread with none. */
export const portalsStatusItem = {
  _tag: 'SlotItem',
  plugin: 'portals',
  slot: 'statusbar.items',
  id: 'portals.status',
  title: 'Portals',
  source: { _tag: 'Island', module: '@notrecode/portals/ui/status' },
} satisfies UiContribution
