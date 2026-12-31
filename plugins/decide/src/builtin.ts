import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'
import { DecideRules, DecisionGate, JevConfig } from './config.ts'

/** A `provider/model` id (`models.list` names them): a settings form draws the model picker for it. */
const ModelId = Schema.String.check(Schema.isNonEmpty()).annotate({ [settingKindKey]: 'model' })

const DecideConfig = Schema.Struct({
  /** The model the default judge uses; the cheapest available model when unset. */
  model: Schema.optionalKey(ModelId).annotate({ description: 'The model `decide.ask` judges with when its input names none.' }),
  /** Output tokens one verdict may spend. Default 1000: a verdict is a JSON line, not an essay. */
  maxOutputTokens: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32_000 }))).annotate({
    description: 'Output tokens one verdict may spend. Default 1000.',
  }),
  /** Judges in front of operations, declared here instead of in a plugin: one `admit` guard per entry. */
  gates: Schema.optionalKey(Schema.Array(DecisionGate)).annotate({
    description:
      'A judge in front of an operation: before each call, `decide.ask` reads the question and criteria against the call’s input, and a fail refuses the call with the reason. None by default; each judged call spends one judge call.',
  }),
  /** A deterministic layer before Jev and the judge turn: declared checks and their exit codes decide. Off by default. */
  rules: Schema.optionalKey(DecideRules).annotate({
    description:
      'A rule before Jev and the judge turn: the evidence read as declared checks and their exit codes (0 passes, anything else fails), no model turn. Off by default; with it on and `modelFallback` off, a call nothing proves is refused instead of guessed.',
  }),
  /** TypeSafe's Jev classifier before the judge turn: off by default, abstains on every failure. */
  jev: Schema.optionalKey(JevConfig).annotate({
    description:
      'Ask TypeSafe’s Jev classifier before the default judge turn: an opt-in second opinion that abstains (the judge turn decides) on a missing key, a timeout, an error or a spent budget. Off by default; it spends one API call per uncached verdict.',
  }),
})
type DecideConfig = typeof DecideConfig.Type

/**
 * The decision seam (`decide.ask`), with the default judge as a separate model turn. On by default because it costs
 * nothing until something asks: a plan step's `Judge` condition is what calls it, and a plugin can replace the judge
 * with a cheaper adapter instead. Jev, when the config turns it on, resolves its key server-side through `Secrets`.
 */
export const decideBuiltin = {
  id: 'decide',
  description: 'The decision seam: decide.ask returns a pass/fail verdict with a reason, judged by a separate model turn by default.',
  enabledByDefault: true,
  config: DecideConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['models'] },
    capabilities: { operations: ['decide.*'], permissions: ['net', 'secrets'] as const, access: { net: true, secrets: ['JEV_API_KEY'] } },
  },
  load: async (config: DecideConfig) => {
    const { decidePlugin } = await import('./plugin.ts')
    return [decidePlugin(config)]
  },
}
