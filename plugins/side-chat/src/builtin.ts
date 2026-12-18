import { SideChatConfig } from './contracts.ts'

/**
 * A side chat about a thread (`threads.side.open`, `threads.side.ask`, `threads.side.promote`): a child conversation that
 * reads the thread's transcript as read-only context, answers in its own thread, and copies an answer the person chose
 * into the thread as a note. On by default: nothing runs until a panel, a CLI call or an agent opens one, and a question
 * spends model tokens only when it is asked.
 */
export const sideChatBuiltin = {
  id: 'side-chat',
  description:
    'A side chat about the current thread: a child thread that reads the thread’s transcript as context, answers without posting into it, and can promote one chosen answer into the thread as a note. Opens in the web side panel and as the TUI’s `side` screen.',
  enabledByDefault: true,
  config: SideChatConfig,
  manifest: {
    tags: ['ui', 'agents'] as const,
    area: 'general' as const,
    requires: { plugins: ['threads', 'runs', 'agent-loop'] },
    capabilities: { operations: ['threads.side.*'] },
  },
  load: async (config: SideChatConfig) => {
    const { sideChatPlugin } = await import('./plugin.ts')
    return [sideChatPlugin(config)]
  },
}
