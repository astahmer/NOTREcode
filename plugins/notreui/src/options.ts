import { Schema } from 'effect'

/** `plugins.builtin.notreui.config`. */
export const NotreUiOptions = Schema.Struct({
  instructions: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Tell agents NOTREui exists: one short paragraph in each thread's instructions, the full syntax read on demand from the `notreui` skill. Default on.",
  }),
  maxSaved: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5_000 }))).annotate({
    description: 'Saved (pinned or imported) cards kept; pinning past it is refused with a hint to delete some. Default 500.',
  }),
})
export type NotreUiOptions = typeof NotreUiOptions.Type
