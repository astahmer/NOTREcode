import { ThreadTitlesConfig } from './config.ts'

/**
 * The `thread-titles` built-in entry, as data (see `@notrecode/drop/builtin`): the runtime builds the registry entry from
 * it, so this module imports no runtime code. On by default: with no model chosen and automatic titles at their default it does
 * nothing on its own; asking for a title needs a chosen model. `notre plugins disable thread-titles`, or its switch in
 * Settings › Plugins, turns it off.
 */
export const threadTitlesBuiltin = {
  id: 'thread-titles',
  description:
    'Generated thread titles: a model or subscription you choose names a thread when you ask, or after its first answer when automatic titles are on.',
  enabledByDefault: true,
  config: ThreadTitlesConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    name: 'Generated titles',
    requires: { plugins: ['threads', 'models'] },
    capabilities: { operations: ['threads.suggestTitle', 'threads.generateTitle'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: ThreadTitlesConfig) => {
    const { threadTitlesPlugin } = await import('./plugin.ts')
    return [threadTitlesPlugin(config)]
  },
}
