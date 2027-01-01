import { PromptLinksOptions } from './settings.ts'

/**
 * The `notret3-prompt-links` built-in entry, as data: a setting, two read-only operations and two UI islands. Off by
 * default so the NOTREt3 pack turns it on; with the plugin off there is no URL reader, no notice and no pending draft.
 */
export const promptLinksBuiltin = {
  id: 'notret3-prompt-links',
  description: 'Prompt links: a URL opens a new thread draft with its prompt, project and model filled in and never sends it; build links from draft fields.',
  enabledByDefault: false,
  config: PromptLinksOptions,
  manifest: {
    tags: ['ui', 'agents'] as const,
    area: 'general' as const,
    name: 'Prompt links',
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['promptLinks.*'], permissions: ['fs'] as const },
  },
  load: async (config: PromptLinksOptions) => {
    const { promptLinksPlugin } = await import('./plugin.ts')
    return [promptLinksPlugin(config)]
  },
}
