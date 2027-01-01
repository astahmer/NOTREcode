import { PromptStashOptions } from './contracts.ts'

/**
 * The `prompt-stash` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Off by default: its setup migrates a SQLite table, so a pack with prompts enables it.
 */
export const promptStashBuiltin = {
  id: 'prompt-stash',
  description:
    'The prompt library: saved prompts to reuse, and the prompts you sent before.',
  enabledByDefault: false,
  config: PromptStashOptions,
  manifest: { tags: ['agents'] as const, area: 'general' as const, name: 'Prompt library', capabilities: { operations: ['prompts.*'] } },
  load: async (config: PromptStashOptions) => {
    const { promptStashPlugin } = await import('./plugin.ts')
    return [promptStashPlugin(config)]
  },
}
