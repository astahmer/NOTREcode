import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Packs panel the plugin manager contributes (`VISION.md` line 380): browsing packs, previewing one and installing
 * it belongs to this plugin, so its kind is declared next to the plugin and its component is the island the page fetches
 * from `@notrecode/plugin-manager/ui/packs` when the panel is drawn — never with the page's first load.
 */
export const packsPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'packs',
  title: 'Packs',
  category: 'system',
  description: 'Plugin packs to install in one step.',
  icon: 'install',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/packs' },
} satisfies UiContribution

/**
 * Discover, the marketplace (Raycast Store, VS Code's Extensions): every plugin `plugins.catalog` lists, with its pitch,
 * screenshots and one switch. `plugin` opens it on one plugin's page (the Agent toolkit's owner links); two panels keep
 * their own search, filters and open plugin in the URL (rule 7).
 */
export const discoverPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'discover',
  title: 'Discover',
  category: 'system',
  description: 'Every plugin this installation has and every plugin its catalogs list, to read about and switch on.',
  icon: 'search',
  multiple: true,
  params: ['plugin'],
  keywords: 'discover marketplace store plugins catalog install enable',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/discover' },
} satisfies UiContribution

/**
 * Settings › Plugins (DSH's and VS Code's extension manager): every plugin with its switch, filters, an info sheet with
 * its settings and versions, and install. The section belongs to the plugin that owns the operations it calls, so turning
 * plugin-manager off takes the page with it instead of leaving a section that answers nothing.
 */
export const pluginsSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'plugin-manager',
  id: 'plugins',
  title: 'Plugins',
  group: 'harness',
  category: 'general',
  rank: 1,
  icon: 'install',
  keywords: 'plugin extensions add-ons addons marketplace store install enable disable update revert versions packs',
  description: 'Install, turn on or off, update and revert plugins.',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/manager' },
} satisfies UiContribution

/** Settings › Setup: the way back into the first run, whose steps the plugins declare (`onboarding.status`). */
export const setupSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'plugin-manager',
  id: 'setup',
  title: 'Setup',
  group: 'harness',
  category: 'general',
  rank: 9,
  icon: 'listChecks',
  keywords: 'onboarding first run welcome accounts project theme recommended plugins',
  description: 'Walk through the first-run setup again.',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/setup-section' },
} satisfies UiContribution

/**
 * The What's new panel (Discover G): the change notes of the plugins this installation runs, read through
 * `plugins.whatsNew`, marked read through `plugins.whatsNewAck`. It is a second kind rather than a tab of the packs panel:
 * a person opens it to read news, not to install anything, and it keeps its own presentation state (rule 7).
 */
export const whatsNewPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'whats-new',
  title: "What's new",
  category: 'system',
  icon: 'bell',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/whats-new' },
} satisfies UiContribution

/**
 * One plugin in detail (owner r18 item 9; VS Code's extension editor, JetBrains' plugin page): its header and the tabs
 * `plugins.info` and `plugins.anatomy` fill. A panel per plugin, opened from Settings › Plugins; two of them keep their
 * own plugin and tab.
 */
export const pluginPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'plugin',
  title: 'Plugin',
  category: 'system',
  icon: 'install',
  description: 'One plugin: what it is, its settings, what it adds, what it needs and what it may do.',
  params: ['plugin'],
  needs: ['plugin'],
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/plugin' },
} satisfies UiContribution

/**
 * Update NOTREcode (owner round 9, dshfiles' Settings › Update DSH): the revisions the checkout notrecode runs from is
 * behind, Check for updates and Update…, read through `installation.updates`. Its rail item counts those revisions, as
 * the inbox's counts its rows: one declaration, the badges every rail item, tab and launcher row already draw. With none
 * to fetch, it counts in green the revisions the checkout holds that the server does not run yet: a restart runs them.
 * It reads again on each `installation.watch` event, never on a timer.
 */
export const updatePanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'notrecode-update',
  title: 'Update NOTREcode',
  category: 'system',
  icon: 'download',
  multiple: false,
  description: 'The revisions the NOTREcode checkout is behind its remote branch, Check for updates and Update.',
  badge: { operation: 'installation.updates', field: 'behind', otherwise: { field: 'restart', tone: 'success' }, watch: 'installation.watch' },
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/update' },
} satisfies UiContribution

/** The status bar's `Update · N` (DSH's chip): drawn only while the checkout is behind, it opens the panel above. */
export const updateChip = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'statusbar.items',
  id: 'notrecode-update.chip',
  title: 'Update NOTREcode',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/update-chip' },
} satisfies UiContribution

/**
 * Share on a solo home (multiplayer M34): stands where the invitations plugin draws Share while sharing is off, and turns
 * it on at the person's press. Pinned like that Share, so a phone keeps it; it draws nothing once the home shares.
 */
export const shareEntry = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'thread.header.actions',
  id: 'plugin-manager.share-entry',
  title: 'Share',
  pinned: true,
  requires: ['sharing.start'],
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/share-entry' },
} satisfies UiContribution

/**
 * A plugin row (`data-plugin`, Settings › Plugins and Discover): Mod+. lists the plugin manager's exposed operations that
 * take the plugin's `id`, Info on Enter and Disable on Mod+Enter.
 */
export const pluginRowKind = {
  _tag: 'RowKind',
  plugin: 'plugin-manager',
  id: 'plugins.plugin',
  kind: 'plugin',
  title: 'Plugin',
  icon: 'package',
  attribute: 'data-plugin',
  fields: ['id'],
  rowActions: ['plugins.info', 'plugins.disable', 'plugins.enable', 'plugins.configure', 'plugins.remove'],
} satisfies UiContribution
