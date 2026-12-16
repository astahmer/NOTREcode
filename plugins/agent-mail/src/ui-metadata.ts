import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Agent messages panel: what agents sent each other, read or answered. An island, loaded from `./ui/messages` when
 * the panel opens; `multiple: true` because each panel keeps its own box in the URL.
 */
export const messagesPanel = {
  _tag: 'PanelKind',
  plugin: 'agent-mail',
  id: 'agent-mail.messages',
  title: 'Agent messages',
  category: 'agents',
  description: 'What agents sent each other, read or answered.',
  icon: 'mail',
  multiple: true,
  keywords: 'mail messages agents inbox sent answered',
  source: { _tag: 'Island', module: '@notrecode/agent-mail/ui/messages' },
} satisfies UiContribution
