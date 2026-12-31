import { Schema } from 'effect'

/**
 * The `launcher` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * On by default: it reads nothing and runs nothing, it only adds the panel a tab strip's `+` opens.
 */
export const launcherBuiltin = {
  id: 'launcher',
  description: "The new tab's launcher: a strip's + opens a list of the panels this page can open, with a search; off, + opens a new thread.",
  enabledByDefault: true,
  config: Schema.Struct({}),
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'New tab launcher', capabilities: { operations: [] } },
  load: async () => {
    const { launcherPlugin } = await import('./plugin.ts')
    return [launcherPlugin()]
  },
}
