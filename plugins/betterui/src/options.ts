import { Schema } from 'effect'

/** `plugins.builtin.betterui.config`. */
export const BetterUiOptions = Schema.Struct({
  instructions: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Tell agents BetterUI exists: one short paragraph in each thread's instructions, the full syntax read on demand from the `betterui` skill. Default on.",
  }),
  maxSaved: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5_000 }))).annotate({
    description: 'Saved (pinned or imported) cards kept; pinning past it is refused with a hint to delete some. Default 500.',
  }),
})
export type BetterUiOptions = typeof BetterUiOptions.Type
