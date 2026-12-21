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

/**
 * Every name a mail tool call reaches the timeline under that a slot can carry: the kernel's own and Claude's
 * `mcp__notrecode__…` spelling of the gateway's tools (the timeline matches a tool view by its exact name). Codex's
 * `notrecode/agents.send` keeps its generic row: a slot name holds no `/`.
 */
const mailTools = ['agents.send', 'mcp__notrecode__agents_send', 'agents.mail', 'mcp__notrecode__agents_mail'] as const

/**
 * A mail tool call reads as the mail it sent or looked up (to, first line, state), drawn by its card: the generic row and
 * its JSON are hidden. The summary keeps the recipient for the terminal and the tool picker.
 */
export const mailToolViews = mailTools.map(
  tool =>
    ({
      _tag: 'ToolView',
      plugin: 'agent-mail',
      id: `agent-mail.view.${tool}`,
      tool,
      label: 'Mail',
      icon: 'mail',
      summary: ['{input.to}'],
      row: 'hidden',
    }) satisfies UiContribution,
)

/** The card under each mail tool call (`timeline.card:<tool>`): one line, from the call's own input and result. */
export const mailCallCards = mailTools.map(
  tool =>
    ({
      _tag: 'SlotItem',
      plugin: 'agent-mail',
      slot: `timeline.card:${tool}`,
      id: `agent-mail.mail-card.${tool}`,
      title: 'Mail',
      source: { _tag: 'Island', module: '@notrecode/agent-mail/ui/mail-card' },
    }) satisfies UiContribution,
)
