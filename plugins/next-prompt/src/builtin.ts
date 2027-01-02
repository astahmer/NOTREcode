import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

/** A `provider/model` id (`models.list` names them): a settings form draws the model picker for it. */
const ModelId = Schema.String.check(Schema.isNonEmpty()).annotate({ [settingKindKey]: 'model' })

const NextPromptConfig = Schema.Struct({
  model: Schema.optionalKey(ModelId).annotate({
    description: 'The model that predicts the next message. A small, fast one is enough; without one nothing is predicted.',
  }),
  maxExcerptChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 100_000 }))).annotate({
    description: 'Character budget of the newest messages the model reads. Default 12000.',
  }),
})
type NextPromptConfig = typeof NextPromptConfig.Type

/**
 * "Suggest next prompt", as data. Off by default: each prediction is one extra model request after every turn the person
 * reads, so the installation or a pack opts in by enabling it with a `model`. Nothing is loaded until then.
 */
export const nextPromptBuiltin = {
  id: 'next-prompt',
  description:
    'Suggest next prompt: after a turn you started, shows the message you will likely send next as grey text in the empty composer: Tab or → puts it in as a draft, Escape hides it. Each prediction spends one extra model request.',
  enabledByDefault: false,
  config: NextPromptConfig,
  manifest: {
    tags: ['ui', 'agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['nextPrompt.*'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: NextPromptConfig) => {
    const { nextPromptPlugin } = await import('./plugin.ts')
    return [nextPromptPlugin(config)]
  },
}
