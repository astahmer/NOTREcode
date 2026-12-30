import { Schema } from 'effect'

/** The themes carry no settings: which one paints is `web.theme`. */
const NotreclaudeThemesOptions = Schema.Struct({})

/**
 * The `notreclaude-themes` built-in entry, as data. Off by default (plans/work/notreclaude.md C6): the NOTREclaude pack
 * turns it on; without the pack the built-in themes stay, and turning it off leaves them.
 */
export const notreclaudeThemesBuiltin = {
  id: 'notreclaude-themes',
  description: 'The six NOTREclaude themes for the web UI: Dark, Light, colour-blind friendly dark and light, and ANSI dark and light.',
  enabledByDefault: false,
  config: NotreclaudeThemesOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'NOTREclaude themes' },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { notreclaudeThemesPlugin } = await import('./plugin.ts')
    return [notreclaudeThemesPlugin()]
  },
}
