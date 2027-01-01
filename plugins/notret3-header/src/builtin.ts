import { Schema } from 'effect'

const HeaderOptions = Schema.Struct({})

/**
 * The `notret3-header` built-in entry, as data. Off by default so the NOTREt3 pack turns it on; with the plugin off the
 * thread header draws no toggles and the same page commands stay on their keys and in the palette.
 */
export const headerBuiltin = {
  id: 'notret3-header',
  description:
    'Three toggles at the end of the thread header: the thread details column, the terminal drawer and the right panel. Each runs the page command its key already runs.',
  enabledByDefault: false,
  config: HeaderOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'Thread header toggles', requires: { plugins: ['threads'] } },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { headerPlugin } = await import('./index.ts')
    return [headerPlugin()]
  },
}
