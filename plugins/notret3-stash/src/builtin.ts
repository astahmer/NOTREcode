import { StashOptions } from './settings.ts'

/**
 * The `notret3-stash` built-in entry, as data. Off by default so the NOTREt3 pack turns it on; with the plugin off
 * there is no stash command, no composer item and no stored drafts.
 */
export const stashBuiltin = {
  id: 'notret3-stash',
  description:
    'Prompt stash: Mod+S stashes the composer draft and its attachments and clears the message box; in an empty message box it restores the newest stashed draft. Never sends.',
  enabledByDefault: false,
  config: StashOptions,
  manifest: {
    tags: ['ui'] as const,
    area: 'general' as const,
    name: 'Prompt stash',
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['composerStash.*'] },
  },
  load: async (config: StashOptions) => {
    const { makeStashPlugin } = await import('./plugin.ts')
    return [makeStashPlugin(config)]
  },
}
