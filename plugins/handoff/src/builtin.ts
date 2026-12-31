import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

/** A `provider/model` id (`models.list` names them): a settings form draws the model picker for it. */
const ModelId = Schema.String.check(Schema.isNonEmpty()).annotate({ [settingKindKey]: 'model' })

const HandoffConfig = Schema.Struct({
  /** Byte budget of a handoff brief. Default 16000. */
  maxBriefBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_024, maximum: 64_000 }))).annotate({
    description: 'Byte budget of a handoff brief. Default 16000.',
  }),
  /** A model-written summary in every summarize brief (spends tokens per handoff). Off by default; `model` is the summarizer. */
  modelSummary: Schema.optionalKey(Schema.Struct({ enabled: Schema.Boolean, model: Schema.optionalKey(ModelId) })).annotate({
    description: 'A model-written summary in every summarize brief (spends tokens per handoff). Off by default; `model` is the summarizer.',
  }),
})
type HandoffConfig = typeof HandoffConfig.Type

/**
 * Handoffs (`threads.handoff`, `handoff.brief`, `handoff.list`). On by default: nothing runs and no model is called until
 * someone hands a thread off; the `agent.run` owner check is one indexed read per turn start without an agent.
 */
export const handoffBuiltin = {
  id: 'handoff',
  description: 'Hand a thread to another agent, agent CLI or model: continue it in place, or start a linked thread from a compact brief.',
  enabledByDefault: true,
  config: HandoffConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['threads.handoff', 'handoff.*'] },
  },
  load: async (config: HandoffConfig) => {
    const { handoffPlugin } = await import('./plugin.ts')
    return [handoffPlugin(config)]
  },
}
