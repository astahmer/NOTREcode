import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Settings › Notifications as data, in the shape `ui.contributions` lists (`plugins/docklayout/src/contracts.ts`, the
 * `SettingsSection` variant of `UiContribution`).
 *
 * A local interface rather than a value typed by `@notrecode/docklayout/contracts`, because `plugins/inbox` cannot depend
 * on the layout package: `node --run lint:cycles` reports the cycle docklayout → mcp → tools-core → inbox → docklayout.
 * The runtime contributes this entry, so this package needs no dependency on the layout plugin either.
 * `apps/web/test/ui-metadata-contract.test.ts` pins this entry to the contract, by decoding it and by holding its type
 * where both packages are visible, since this one cannot say `satisfies UiContribution` at home.
 */
export interface PushSettingsSectionKind {
  readonly _tag: 'SettingsSection'
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly group: 'plugins'
  readonly icon: string
  readonly keywords: string
  readonly source: { readonly _tag: 'Island'; readonly module: string }
}

/**
 * Settings › Notifications: the per-device push switch, an Effect UI island (`./ui/push.ts`). The opt-in is the
 * browser's own (`Notification`, `navigator.serviceWorker`, `PushManager`), so the section runs in the page; disabling
 * the plugin removes the section with it.
 */
export const pushSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'web-push',
  id: 'web-push.settings',
  title: 'Notifications',
  group: 'plugins',
  icon: 'bell',
  keywords: 'push browser alerts',
  source: { _tag: 'Island', module: '@notrecode/inbox/ui/push' },
} satisfies PushSettingsSectionKind

/**
 * Settings › Notifications › Email (M51): the relay notification mail goes through, edited as a form, its Send test and
 * the mail the relay refused for good (`./ui/email.ts`). The inbox center contributes it, so it is there before email is
 * set up: it is how email gets set up. Its `plugin` is `email` rather than `inbox`, so it never takes over the inbox's
 * own settings form (a plugin's first section owns that form).
 */
export const emailSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'email',
  id: 'inbox.email',
  title: 'Email',
  group: 'plugins',
  icon: 'bell',
  keywords: 'notifications email mail smtp relay digest test',
  source: { _tag: 'Island', module: '@notrecode/inbox/ui/email' },
} satisfies PushSettingsSectionKind

/**
 * The Notifications panel (`./ui/notifications.ts`): every notice and question that waits for a person, with its
 * actions. The bell's "open as a tab" opens it; one per installation, so opening it again focuses the open one. Its
 * pill draws `inbox.counts`' `badge` as the bell's does (the unread For you and Needs action rows by default), read again
 * on each `inbox.changes` signal.
 */
export const notificationsPanel = {
  _tag: 'PanelKind',
  plugin: 'inbox',
  id: 'notification-inbox',
  title: 'Notifications',
  category: 'work',
  description: 'Notifications and questions that wait for you.',
  icon: 'bell',
  multiple: false,
  // Danger while an ask waits on the person, as the bell's pill is (`bell.ts`): the phone's bar shows this one, and it
  // draws the same number (`badge`: `inbox.badge` says what it counts, never a view's own sum).
  badge: { operation: 'inbox.counts', field: 'badge', watch: 'inbox.changes', watchSnapshot: false, dangerField: 'needsAction' },
  source: { _tag: 'Island', module: '@notrecode/inbox/ui/notifications' },
} satisfies UiContribution

/**
 * The left rail foot's Notifications (owner rounds 6 and 11): the bell with its unread pill, an island (`./ui/bell.ts`)
 * that opens the inbox as a popover (a sheet from the phone's menu) with a way to the full Notifications panel. Only an
 * enabled inbox contributes it. Rank 300: after the page's Install (200), before WebMCP's Pair (400) and the theme
 * switch (500).
 */
export const notificationsLauncher = {
  _tag: 'SlotItem',
  plugin: 'inbox',
  slot: 'shell.rail-foot',
  id: 'open-notifications',
  title: 'Notifications',
  icon: 'bell',
  rank: 300,
  source: { _tag: 'Island', module: '@notrecode/inbox/ui/bell' },
} satisfies UiContribution

/**
 * The thread list's unread notices (`./ui/row-badge.ts`): a `thread.row.badges` item, so the list knows nothing of the
 * inbox and another plugin can badge a row the same way. It draws no pill, only a count a screen reader reads, and reads a
 * picked thread's notices. Disabling the plugin removes it.
 */
export const rowBadge = {
  _tag: 'SlotItem',
  plugin: 'inbox',
  slot: 'thread.row.badges',
  id: 'inbox.row-badge',
  title: 'Unread notifications',
  source: { _tag: 'Island', module: '@notrecode/inbox/ui/row-badge' },
} satisfies UiContribution

/**
 * The inbox's two counts as status items (`inbox.counts`): what is unread for the person (`badge`: For you and Needs
 * action by default, never the agents' runs unless `inbox.badge` is `everything`), and what waits on a person (warning
 * tone).
 * `notre status` prints them under Activity; a bar (the web's, the TUI's line) offers them hidden, beside the thread
 * list's unread count and the rail's bell, which count the same rows.
 */
export const unreadStatus = {
  _tag: 'StatusItem',
  plugin: 'inbox',
  id: 'unread',
  title: 'Unread for you',
  icon: 'mail',
  query: { operation: 'inbox.counts', field: 'badge', watch: 'inbox.changes', watchSnapshot: false },
  label: ['inbox {count} unread · notre inbox'],
  rank: 100,
  hiddenByDefault: true,
} satisfies UiContribution

export const needsYouStatus = {
  _tag: 'StatusItem',
  plugin: 'inbox',
  id: 'needs-you',
  title: 'Needs you',
  icon: 'bell',
  query: { operation: 'inbox.counts', field: 'needsYou', watch: 'inbox.changes', watchSnapshot: false },
  label: ['inbox {count} need you · notre inbox'],
  tone: 'warning',
  rank: 101,
  hiddenByDefault: true,
} satisfies UiContribution
