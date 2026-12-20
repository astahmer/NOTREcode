import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Settings › Decisions: the judge model, who asks the judge and the gates (`./ui/decisions.ts`, loaded when a person
 * opens the section), above the plugin's own form. Under Agents & models, beside Models: the judge is a model choice.
 */
export const decisionsSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'decide',
  id: 'decide.settings',
  title: 'Decisions',
  group: 'plugins',
  category: 'models',
  rank: 6,
  keywords: 'judge decide.ask jev gates callers verdict model',
  icon: 'check',
  source: { _tag: 'Island', module: '@notrecode/decide/ui/decisions' },
} satisfies UiContribution
