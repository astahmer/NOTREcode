import { Schema } from 'effect'

/**
 * The `shared-work` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * On by default and separate from Workstreams: switching shared work off leaves the board and every local task working,
 * and switching Workstreams off leaves the shared list working. Loading it reads no file and makes no network call; a
 * connection is read only when an operation is called.
 */
export const sharedWorkBuiltin = {
  id: 'shared-work',
  description:
    'Shares selected open Workstream tasks with a maintainer service and takes them from a shared list: review the exact public text, approve it, take a task and hand in its pull request.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  manifest: {
    tags: ['collaboration'] as const,
    area: 'general' as const,
    name: 'Shared work',
    capabilities: { operations: ['sharedWork.*'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async () => {
    const { sharedWorkPlugin } = await import('./plugin.ts')
    return [sharedWorkPlugin()]
  },
}
