import { DraftNamesOptions } from './settings.ts'

/**
 * The `draft-names` built-in entry, as data (the runtime builds it with its own `builtin()`). It adds no operation and no
 * table, only the drawer above the message box, which reads the names already on the page.
 */
export const draftNamesBuiltin = {
  id: 'draft-names',
  description: 'Asks which file or thread you mean while you write a message, so the agent gets the real one.',
  // Off by default (owner, 2026-12-28): a person who wants the question turns it on in Plugins.
  enabledByDefault: false,
  config: DraftNamesOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'Names in drafts' },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async (config: DraftNamesOptions) => {
    const { draftNamesPlugin } = await import('./index.ts')
    return [draftNamesPlugin(config)]
  },
}
