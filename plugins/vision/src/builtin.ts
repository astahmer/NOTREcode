import { VisionConfig } from './config.ts'

/**
 * The `vision` built-in entry, as data (see `@notrecode/drop/builtin`). The shipped `standard` profile turns it off.
 * Enabled, it spends nothing on its own, only when a blind agent or a person asks it to look at an image, and a model with
 * vision is never offered its tool.
 */
export const visionBuiltin = {
  id: 'vision',
  description:
    'Vision for models that cannot read images: they ask a cheap model that can (vision.model, else the cheapest) to describe an image or answer a question about it.',
  enabledByDefault: true,
  config: VisionConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    name: 'Vision for blind models',
    requires: { plugins: ['models', 'artifacts'] },
    capabilities: { operations: ['vision.look'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: VisionConfig) => {
    const { visionPlugin } = await import('./plugin.ts')
    return [visionPlugin(config)]
  },
}
