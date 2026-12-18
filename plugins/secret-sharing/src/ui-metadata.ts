import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** The Secrets page as data: its own `./ui/secrets` island, loaded when a panel first draws it. */
export const secretsPanel = {
  _tag: 'PanelKind',
  plugin: 'secret-sharing',
  id: 'secrets',
  title: 'Secrets',
  category: 'people',
  description: 'Every secret this installation knows, and the machines each one is shared with.',
  icon: 'key',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/secret-sharing/ui/secrets' },
} satisfies UiContribution
