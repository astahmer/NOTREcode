import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/** DSH's account chips in the status bar: each enabled account's quota at a glance, its cards on a press. */
export const accountStatusChips = {
  _tag: 'SlotItem',
  plugin: 'ai-accounts',
  slot: 'statusbar.items',
  id: 'ai-accounts.status',
  title: 'AI accounts',
  icon: 'key',
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/status' },
} satisfies UiContribution

/**
 * The thread header's account and model (owner round 8): after who is here and before the diff (owner round 44's bar:
 * title, presence, model, diff, Share, ⋯). Pinned: a phone's one-line header keeps its mark when every other chip folds
 * into the ⋯.
 */
export const routeChip = {
  _tag: 'SlotItem',
  plugin: 'ai-accounts',
  slot: 'thread.header.actions',
  id: 'ai-accounts.route',
  title: 'Account and model',
  after: ['presence.watching'],
  before: ['reviews.diff-stat', 'invites.share'],
  // Owner round 38: the model stays in the header, on every thread, whether or not it has a composer: it is how a person
  // sees which model a thread ran on, and "+N" which others before. A phone keeps the provider's mark beside the title.
  pinned: true,
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/route-chip' },
} satisfies UiContribution

/** The first-run card's account steps: the Accounts view, drawn by plugin-manager without importing it. */
export const setupAccounts = {
  _tag: 'SlotItem',
  plugin: 'ai-accounts',
  slot: 'setup.accounts',
  id: 'ai-accounts.setup',
  title: 'Accounts',
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/setup-accounts' },
} satisfies UiContribution

/**
 * DSH's AI accounts page as a panel: the accounts and built-in providers on the left, the selected one's Models,
 * Settings and Usage on the right. `multiple`: two panels keep their own selection, search and tab (writing plugins
 * rule 7).
 */
export const accountsPanel = {
  _tag: 'PanelKind',
  plugin: 'ai-accounts',
  id: 'ai-accounts',
  title: 'AI accounts',
  category: 'people',
  icon: 'model',
  multiple: true,
  // The route chip opens it on one account; opening it on an account already open focuses that tab.
  params: ['account'],
  paletteLabel: 'Open AI accounts',
  description: 'Accounts, their models, settings and usage',
  // A list beside its detail, whose name is the heading.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/panel' },
} satisfies UiContribution

/**
 * Settings › Accounts (DSH's AI accounts settings): the CLI logins found on this machine, one row per account with its
 * sign-in state and quota, and the forms that add one. Listed while ai-accounts is on.
 */
export const accountsSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'ai-accounts',
  id: 'ai-accounts.accounts',
  title: 'Accounts',
  group: 'harness',
  category: 'models',
  icon: 'key',
  keywords: 'login sign in api key provider claude codex quota',
  description: 'The provider accounts agents run on, and how each signs in.',
  rank: 0,
  // A turn with no model, and the model picker with nothing to run, are fixed by adding an account here.
  fixes: ['AgentModelMissing', 'TurnRouteMissing'],
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/accounts' },
} satisfies UiContribution

/** Settings › Agent CLIs: the official CLIs on this machine and its fleet, their versions and the one update plan. */
export const harnessesSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'ai-accounts',
  id: 'ai-accounts.harnesses',
  title: 'Agent CLIs',
  group: 'harness',
  category: 'models',
  icon: 'wrench',
  keywords: 'cli update version fleet claude codex opencode',
  description: 'The provider CLIs on this machine and the fleet, and their updates.',
  rank: 3,
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/harnesses' },
} satisfies UiContribution

/** The thread list's quota ring: which account the next turn uses, from recorded readings, and the quota panel on a press. */
export const quotaRing = {
  _tag: 'SlotItem',
  plugin: 'ai-accounts',
  slot: 'threads.list-toolbar',
  id: 'ai-accounts.quota-ring',
  title: 'Quota ring',
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/quota-ring' },
} satisfies UiContribution

/** The limit card above the composer while a message waits behind a spent usage limit: which account is out, when it resets, and one press to continue on another account or wait. */
export const limitCard = {
  _tag: 'SlotItem',
  plugin: 'ai-accounts',
  slot: 'thread.composer.dock',
  id: 'ai-accounts.limit-card',
  title: 'Usage limit',
  rank: 470,
  asks: true,
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/limit-card' },
} satisfies UiContribution

/**
 * Quota as a panel, opened from the ring: "Next turn uses <name>" with the ring, its percent used and reset, and every
 * account's windows below. `multiple`: two panels keep their own state (writing plugins rule 7).
 */
export const quotaPanel = {
  _tag: 'PanelKind',
  plugin: 'ai-accounts',
  id: 'ai-accounts-quota',
  title: 'Quota',
  category: 'people',
  icon: 'activity',
  multiple: true,
  paletteLabel: 'Open Quota',
  keywords: 'quota usage limits accounts',
  description: 'Which account the next turn uses, and what each account has left',
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/ai-accounts/ui/quota-view' },
} satisfies UiContribution

export const usageHiddenCommand = {
  _tag: 'PageCommand',
  plugin: 'ai-accounts',
  id: 'page.aiaccounts.usagehidden',
  title: 'Choose the accounts hidden in the usage popover',
  description:
    'Sets which accounts the usage popover leaves out (`ai-accounts.usageHidden`), as its Undo does; an empty list shows them all. The accounts stay on. Runs only when the person asked.',
  input: PageCommands.input(Schema.Struct({ accounts: Schema.Array(Schema.String) })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'config.set', input: { key: 'ai-accounts.usageHidden', value: '{input.accounts}' } },
} satisfies UiContribution
