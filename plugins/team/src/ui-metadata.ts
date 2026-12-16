import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Team: one roster and one feed for the installation, so no param; two panels keep their own owner filter. */
export const teamPanel = {
  _tag: 'PanelKind',
  plugin: 'team',
  id: 'team',
  title: 'Team',
  category: 'people',
  icon: 'users',
  multiple: false,
  description: 'Who works in this installation and what each is doing.',
  source: { _tag: 'Island', module: '@notrecode/team/ui/team' },
} satisfies UiContribution
