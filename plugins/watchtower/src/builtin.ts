import { Schema } from 'effect'
import { WatchtowerOptions, WeeklyOptions } from './options.ts'

export const WatchtowerConfig = Schema.Struct({
  ...WatchtowerOptions.fields,
  weekly: Schema.optionalKey(WeeklyOptions).annotate({
    description: 'The weekly run kind (`watchtower.weekly`): when it skips because a scan is fresh, and where it writes the report.',
  }),
})
export type WatchtowerConfig = typeof WatchtowerConfig.Type

/**
 * The `watchtower` built-in entry, as data: watchtower and its weekly run kind (`watchtower.weekly`) under one id, so
 * `plugins.builtin.watchtower.config` holds both (`weekly` is the run's options). A scan reads git and `--help` output,
 * never on its own.
 */
export const watchtowerBuiltin = {
  id: 'watchtower',
  description: 'Watches related agent tools and keeps the feature map and COMPARISON.md current (watchtower.* and the watchtower.weekly run kind).',
  enabledByDefault: true,
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
  config: WatchtowerConfig,
  manifest: { area: 'advanced' as const, tags: ['integrations'] as const },
  load: async (config: WatchtowerConfig) => {
    const { watchtowerEntryPlugins } = await import('./builtin-plugins.ts')
    return watchtowerEntryPlugins(config)
  },
}
