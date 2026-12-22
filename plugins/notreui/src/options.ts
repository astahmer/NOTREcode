import { Schema } from 'effect'
import { componentAdviceModes } from './advice-modes.ts'

/** `plugins.builtin.notreui.config`. */
export const NotreUiOptions = Schema.Struct({
  instructions: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Tell agents NOTREui exists: one short paragraph in each thread's instructions, the full syntax read on demand from the `notreui` skill. Default on.",
  }),
  componentAdvice: Schema.optionalKey(Schema.Literals(componentAdviceModes)).annotate({
    description:
      "Let an agent ask the installation's judge (`decide.ask`: Jev when `decide.jev` is on, else a cheap model) which components suit its data, with `notreui.suggest`. Nothing is asked when a person sends a message: `decide` only tells agents they may ask when unsure, and each ask sends one sentence describing the data, in five small judge calls. It needs Jev or a model account `decide.ask` can call. Default `off`.",
  }),
  maxSaved: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5_000 }))).annotate({
    description: 'Saved cards kept, pinned or pasted in; pinning past it is refused with a hint to delete some. Default 500.',
  }),
})
export type NotreUiOptions = typeof NotreUiOptions.Type
