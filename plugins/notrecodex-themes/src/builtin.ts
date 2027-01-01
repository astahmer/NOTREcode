import { Schema } from 'effect'

/** The themes carry no settings: which one paints is `web.theme`. */
const NotrecodexThemesOptions = Schema.Struct({})

/**
 * The `notrecodex-themes` built-in entry, as data. Off by default: the NOTREcodex pack turns it on. It adds no operation,
 * table or fiber, only the Codex Theme UI contribution Settings › Appearance offers; turning it off leaves the built-in
 * themes and every other plugin's themes.
 */
export const notrecodexThemesBuiltin = {
  id: 'notrecodex-themes',
  description: 'The Codex palette for the web UI, ported from Codex TUI default colours; off until the NOTREcodex pack turns it on.',
  enabledByDefault: false,
  config: NotrecodexThemesOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'NOTREcodex themes' },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { notrecodexThemesPlugin } = await import('./index.ts')
    return [notrecodexThemesPlugin()]
  },
}
