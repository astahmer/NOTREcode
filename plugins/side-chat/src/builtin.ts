import { Schema } from 'effect'

/**
 * A side chat about a thread (`threads.side.open`, `threads.side.ask`, `threads.side.promote`): a fork of the thread that
 * only reads, answers for itself, and copies an answer the person chose into the thread as a note. On by default: nothing
 * runs until a panel, a CLI call or an agent opens one, and a question spends model tokens only when it is asked.
 */
export const sideChatBuiltin = {
  id: 'side-chat',
  description:
    'A side chat about the current thread: a fork of it that knows what was said so far, only reads, answers without posting into the thread, and can promote one chosen answer into it as a note. Opens in the web side panel and as the TUI’s `side` screen.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  manifest: {
    tags: ['ui', 'agents'] as const,
    area: 'general' as const,
    requires: { plugins: ['threads', 'runs', 'agent-loop'] },
    capabilities: { operations: ['threads.side.*'] },
  },
  load: async () => {
    const { sideChatPlugin } = await import('./plugin.ts')
    return [sideChatPlugin()]
  },
}
