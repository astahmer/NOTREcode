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

/**
 * Who needs approval (D39): whose agent changes in one thread wait for its owner. A thread panel, so the thread menu lists
 * it with the thread's other settings; Share links to it from its people list.
 */
export const threadApprovalsPanel = {
  _tag: 'PanelKind',
  plugin: 'members',
  id: 'thread-approvals',
  title: 'Who needs approval',
  category: 'people',
  icon: 'check',
  multiple: true,
  params: ['threadId'],
  description: 'Whose agent changes in this thread wait for the owner.',
  keywords: 'approval approve permission share people agents owner',
  source: { _tag: 'Island', module: '@notrecode/members/ui/approvals' },
} satisfies UiContribution
