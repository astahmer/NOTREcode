import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** The side chat: one per thread, in the right dock, so the thread it is about keeps its own panel. */
export const sideChatPanel = {
  _tag: 'PanelKind',
  plugin: 'side-chat',
  id: 'side-chat',
  title: 'Side chat',
  category: 'agents',
  icon: 'chat',
  multiple: true,
  params: ['threadId'],
  // A conversation column fills its pane, as the thread's own does.
  pageColumn: false,
  opensIn: 'right',
  paletteLabel: 'Copy side chat answers into the thread',
  description: 'The answers of this thread’s side chat, each with a button that copies it into the thread.',
  // A conversation, as the thread’s own panel.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/side-chat/ui/side-chat' },
} satisfies UiContribution
