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
      "Ask the installation's judge (`decide.ask`: Jev when `decide.jev` is on, else a cheap model) which components suit the answer to each message a person sends, and pass them to the agent as a suggestion. `decide` spends one judge call per message, six when a card suits the answer, and the send waits for them up to 8 seconds. It needs Jev or a model account `decide.ask` can call: with CLI subscriptions alone no judge answers and nothing is suggested. Default `off`.",
  }),
  maxSaved: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5_000 }))).annotate({
    description: 'Saved (pinned or imported) cards kept; pinning past it is refused with a hint to delete some. Default 500.',
  }),
})
export type NotreUiOptions = typeof NotreUiOptions.Type
