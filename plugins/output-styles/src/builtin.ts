import { Schema } from 'effect'

/** What `plugins.builtin.output-styles.config` holds. */
export const OutputStylesConfig = Schema.Struct({
  style: Schema.optionalKey(Schema.String).annotate({
    title: 'Style',
    description:
      'The output style whose instructions join every turn’s system prompt, by name (for example `concise`). Empty, `none` or `default` applies no style. `notre output-styles list` shows the built-in, user and project styles. Default none.',
  }),
})
export type OutputStylesConfig = typeof OutputStylesConfig.Type

/**
 * The `output-styles` built-in entry, as data. Off by default (plans/work/notreclaude.md C6): the NOTREclaude pack turns
 * it on; without it the agent has no style and nothing here reads a file.
 */
export const outputStylesBuiltin = {
  id: 'output-styles',
  description: 'Output styles: named system-prompt blocks that change how the agent writes, picked by the `style` setting.',
  enabledByDefault: false,
  config: OutputStylesConfig,
  manifest: {
    area: 'models' as const,
    tags: ['agents'] as const,
    name: 'Output styles',
    requires: { plugins: ['instructions'] },
    capabilities: { operations: ['outputStyles.*'], permissions: ['fs'] as const },
  },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async (config: OutputStylesConfig) => {
    const { outputStylesPlugin } = await import('./plugin.ts')
    return [outputStylesPlugin({ style: config.style ?? '' })]
  },
}
