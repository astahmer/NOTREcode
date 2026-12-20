import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Settings › Multiplayer: the one place for the sharing options (each written to the plugin that owns it) and the Active
 * exposure table with Revoke and Revoke all. Under People & sharing, after Members.
 */
export const settingsSection = {
  _tag: 'SettingsSection',
  plugin: 'multiplayer',
  id: 'multiplayer',
  title: 'Multiplayer',
  group: 'harness',
  category: 'people',
  icon: 'users',
  keywords: 'share sharing public page link invitation invite guest expose exposure revoke tunnel public url organization rule',
  description: 'Who can reach what: sharing options, and everything shared right now with a Revoke each.',
  rank: 2,
  source: { _tag: 'Island', module: '@notrecode/multiplayer/ui/settings' },
} satisfies UiContribution

/**
 * The thread's reach in its top bar, next to Share: `Private`, `Organization`, `2 guests · 1 public page`, `Reachable from
 * the internet`. A press opens Share. Before Share, so the bar reads "who can see this", then the button that changes it.
 */
export const headerChip = {
  _tag: 'SlotItem',
  plugin: 'multiplayer',
  slot: 'thread.header.actions',
  id: 'multiplayer.reach',
  before: ['invites.share'],
  title: 'Who can reach this thread',
  placement: 'bar',
  source: { _tag: 'Island', module: '@notrecode/multiplayer/ui/header-chip' },
} satisfies UiContribution
