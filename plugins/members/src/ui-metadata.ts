import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Settings › Members: the organizations of this installation, their members and roles, and the invitations. Listed while members is on. */
export const membersSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'members',
  id: 'members',
  title: 'Members',
  group: 'harness',
  category: 'advanced',
  icon: 'users',
  keywords: 'members roles invite organization people',
  description: 'Who can use this installation.',
  rank: 10,
  source: { _tag: 'Island', module: '@notrecode/members/ui/members' },
} satisfies UiContribution
