import { Schema } from 'effect'
import { ModelsSettings, SerializedTurn } from './settings.ts'

/** `plugins.builtin.models.config`: the provider settings, plus the two test-only models a harness turns on. */
export const ModelsEntryConfig = Schema.Struct({
  ...ModelsSettings.fields,
  scripted: Schema.optionalKey(
    Schema.Struct({
      turns: Schema.Array(SerializedTurn),
      models: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ).annotate({
    description:
      'Demos and tests: replay these model turns as the `scripted` provider (models `scripted/<name>`, default `scripted/default`), without an account. `NOTRECODE_SCRIPTED_MODEL=<file>` sets it on the CLI and the dev web app.',
  }),
  offline: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Test harnesses: load `offline/default`, a model that answers without an account and names how to add one. `NOTRECODE_OFFLINE_MODEL=1` sets it; a live install never needs it.',
  }),
})
export type ModelsEntryConfig = typeof ModelsEntryConfig.Type

/** The `models` built-in entry, as data. */
export const modelsBuiltin = {
  id: 'models',
  description: 'Language-model access and provider plugins; accounts come from plugins.builtin.models.config.accounts.',
  enabledByDefault: true,
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
  config: ModelsEntryConfig,
  manifest: { area: 'models' as const, tags: ['agents'] as const },
  load: async (config: ModelsEntryConfig) => {
    const { modelsEntryPlugins } = await import('./builtin-plugins.ts')
    return modelsEntryPlugins(config)
  },
}
