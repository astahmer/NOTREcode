import { Schema } from 'effect'

/** The themes carry no settings: which one paints is `web.theme`. */
const Notret3ThemesOptions = Schema.Struct({})

/**
 * The `notret3-themes` built-in entry, as data. Off by default: the NOTREt3 pack turns it on (plan N4). It adds no
 * operation, table or fiber, only the six Theme UI contributions Settings › Appearance offers; turning it off leaves
 * the built-in themes and every other plugin's themes.
 */
export const notret3ThemesBuiltin = {
  id: 'notret3-themes',
  description: 'The six NOTREt3 themes for the web UI (Default, Chat, Grove, Ocean, Ember, Iris); off until the pack turns them on.',
  enabledByDefault: false,
  config: Notret3ThemesOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'NOTREt3 themes' },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { notret3ThemesPlugin } = await import('./index.ts')
    return [notret3ThemesPlugin()]
  },
}
