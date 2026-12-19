import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** The Arena panel as data, in the shape `ui.contributions` lists: the palette and the layout reach it without loading a view. */
export const arenaPanel = {
  _tag: 'PanelKind',
  plugin: 'skill-bench',
  id: 'arena',
  title: 'Skill arena',
  category: 'work',
  description: 'Skill matches: the latest versus card, each task’s pair, and the leaderboard.',
  icon: 'check',
  multiple: false,
  source: { _tag: 'Island', module: '@notrecode/skill-bench/ui/arena' },
} satisfies UiContribution
