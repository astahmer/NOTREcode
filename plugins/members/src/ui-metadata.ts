import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Settings › Members: the organizations of this installation, their members and roles, and the invitations. Listed while members is on. */
export const membersSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'members',
  id: 'members',
  title: 'Members',
  group: 'harness',
  category: 'people',
  icon: 'users',
  keywords: 'members roles invite organization people',
  description: 'Who can use this installation.',
  rank: 1,
  source: { _tag: 'Island', module: '@notrecode/members/ui/members' },
} satisfies UiContribution

/**
 * Who a new thread reaches, above its composer until the first message (multiplayer D71, D74): "Shared with Backend ·
 * Keep private" when a project rule shared it, else "Private" or its organization. Rank 90: above the plan, goals and
 * reminders, since it is about the message not yet sent.
 */
export const composerAudience = {
  _tag: 'SlotItem',
  plugin: 'members',
  slot: 'thread.composer.dock',
  id: 'members.composer-audience',
  rank: 90,
  title: 'Who this thread reaches',
  requires: ['threads.access'],
  source: { _tag: 'Island', module: '@notrecode/members/ui/composer-audience' },
} satisfies UiContribution

/** The header's audience chip, "Backend · via project rule" (D74), only when a rule shared the thread: after the backlog item (62). */
export const headerAudience = {
  _tag: 'SlotItem',
  plugin: 'members',
  slot: 'thread.header.lead',
  id: 'members.header-audience',
  rank: 66,
  title: 'Audience',
  requires: ['threads.access'],
  source: { _tag: 'Island', module: '@notrecode/members/ui/header-audience' },
} satisfies UiContribution

/** "via project rule" on a thread row the rule shared (D74); other rows draw nothing. */
export const rowAudience = {
  _tag: 'SlotItem',
  plugin: 'members',
  slot: 'thread.row.badges',
  id: 'members.row-audience',
  title: 'Shared by a project rule',
  requires: ['threads.ruleShared'],
  source: { _tag: 'Island', module: '@notrecode/members/ui/row-audience' },
} satisfies UiContribution
