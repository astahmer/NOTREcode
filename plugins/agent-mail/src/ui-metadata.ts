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

/**
 * A mail as a reference: the mail card's "reply to" in a thread names the mail it answers, read with `agents.mail`, and
 * a click opens the thread it was posted to. Left out of a bare `@` list: a person seldom mentions a mail by hand.
 */
export const mailMentionSource = {
  _tag: 'MentionSource',
  plugin: 'agent-mail',
  id: 'agent-mail.mails',
  kind: 'mail',
  title: 'Agent messages',
  icon: 'mail',
  rank: 80,
  bare: 0,
  operation: 'agents.read',
  input: { box: 'all', limit: 50 },
  target: 'id',
  label: ['{body}'],
  detail: ['{from.id}', '{createdAt|ago}'],
  chip: {
    read: { operation: 'agents.mail', input: { id: '{target}' } },
    label: ['{body}'],
    card: ['From {from.id}', 'To {to}', 'Sent {createdAt|ago}'],
    open: { command: 'page.thread.open', input: { threadId: '{thread}', newTab: true } },
  },
} satisfies UiContribution
