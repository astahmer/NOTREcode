import { Schema } from 'effect'

/** No settings yet: the bounds are fixed (`contracts.ts`). */
const CommentsOptions = Schema.Struct({})

/**
 * The `comments` built-in entry, as data (the runtime builds it with its own `builtin()`, `distribution-entries.ts`).
 * On by default: it spends nothing until a person comments, and it needs the threads plugin, whose messages it anchors on.
 */
export const commentsBuiltin = {
  id: 'comments',
  description: 'Comment on a thread’s messages for the people sharing it: discussions, replies, Resolve and @mentions.',
  enabledByDefault: true,
  // Comments are for the people sharing a thread: a solo installation leaves them off until the first Share (M34).
  people: true as const,
  config: CommentsOptions,
  manifest: {
    tags: ['ui', 'collaboration'] as const,
    area: 'general' as const,
    name: 'Comments',
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['comments.*'] },
  },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { commentsPlugin } = await import('./index.ts')
    return [commentsPlugin()]
  },
}
