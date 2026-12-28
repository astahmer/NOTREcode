import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Settings › ChatGPT plan: the sign-in a person starts, finishes and ends themselves, and where its usage is managed. */
export const planSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'chatgpt-plan',
  id: 'chatgpt-plan',
  title: 'ChatGPT plan',
  group: 'harness',
  category: 'models',
  icon: 'key',
  keywords: 'openai chatgpt subscription plan sign in login account credits usage limit',
  description: 'Run the built-in agent on your ChatGPT plan, with OpenAI’s own sign-in.',
  rank: 7,
  source: { _tag: 'Island', module: '@notrecode/chatgpt-plan/ui/settings' },
} satisfies UiContribution

/** "Using ChatGPT plan · Manage usage" by the composer while its model is one of the plan's; nothing for any other model. */
export const planComposerLine = {
  _tag: 'SlotItem',
  plugin: 'chatgpt-plan',
  slot: 'thread.composer.meter',
  id: 'chatgpt-plan.line',
  title: 'ChatGPT plan in use',
  source: { _tag: 'Island', module: '@notrecode/chatgpt-plan/ui/composer-line' },
} satisfies UiContribution
