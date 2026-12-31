import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The new tab's view picker (owner round 8, item 6; DSH's "Choose a view" without its thread group): a tab strip's `+`
 * opens it (`newTab`), and picking a view opens that view in its place. Several at once: each `+` is its own tab.
 */
export const launcherPanel = {
  _tag: 'PanelKind',
  plugin: 'launcher',
  id: 'launcher',
  title: 'New tab',
  description: 'Choose a panel to open here.',
  icon: 'plus',
  multiple: true,
  newTab: true,
  // The picker's own 880 px lane is the default, not a cap: the shared width handle can widen it like any page.
  pageColumn: 'lane',
  // Its search field is the top.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/launcher/ui/launcher' },
} satisfies UiContribution
