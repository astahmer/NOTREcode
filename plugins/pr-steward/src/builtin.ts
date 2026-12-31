import { PrStewardSettings } from './settings.ts'

/**
 * The `pr-steward` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Off by default: it wakes agents (model tokens) and runs `gh` on its own. Enable it with
 * `notre plugins enable pr-steward`; it needs the triggers plugin to watch, and threads plus the agent loop to wake.
 */
export const prStewardBuiltin = {
  id: 'pr-steward',
  description:
    'Watches GitHub pull requests for a thread: wakes its agent on review feedback or failing CI, keeps the branch updated, never merges on its own.',
  enabledByDefault: false,
  config: PrStewardSettings,
  manifest: {
    tags: ['vcs', 'integrations', 'agents'] as const,
    area: 'models' as const,
    name: 'PR steward',
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['prSteward.*'], permissions: ['process'] as const },
  },
  load: async (config: PrStewardSettings) => {
    const { prStewardPlugin } = await import('./plugin.ts')
    return [prStewardPlugin(config)]
  },
}
