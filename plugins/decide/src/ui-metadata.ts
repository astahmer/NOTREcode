import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Decisions panel: who answers `decide.ask` and every place that asks it (`./ui/decisions.ts`, loaded when a person
 * opens the panel). The callers are content a person searches, so a rail panel (`opensIn: 'main'`); Settings › Decide
 * keeps the plugin's own form (judge model, gates, rules, Jev).
 */
export const decisionsPanel = {
  _tag: 'PanelKind',
  plugin: 'decide',
  id: 'decisions',
  title: 'Decisions',
  multiple: false,
  rail: true,
  opensIn: 'main',
  description: 'Who answers the judge, and every place that asks it.',
  keywords: 'judge decide.ask jev gates callers verdict model',
  icon: 'check',
  source: { _tag: 'Island', module: '@notrecode/decide/ui/decisions' },
} satisfies UiContribution
