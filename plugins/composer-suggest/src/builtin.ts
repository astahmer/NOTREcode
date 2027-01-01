import { ComposerSuggestConfig } from './contracts.ts'

/**
 * The `composer-suggest` built-in entry, as data (the runtime builds the registry entry from it). On by default: its
 * sources are local reads and spend no tokens.
 */
export const composerSuggestBuiltin = {
  id: 'composer-suggest',
  description:
    'Suggestions in the message box while you type (composer.suggest): the rest of a sentence you wrote before in this project, a file path, a skill, a `/` command or a word of this thread. Local only, no tokens.',
  enabledByDefault: true,
  config: ComposerSuggestConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'general' as const,
    name: 'Message box suggestions',
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['composer.suggest', 'composer.suggestCandidates'] },
  },
  load: async (config: ComposerSuggestConfig) => {
    const { composerSuggestPlugin } = await import('./plugin.ts')
    return [composerSuggestPlugin(config)]
  },
}
