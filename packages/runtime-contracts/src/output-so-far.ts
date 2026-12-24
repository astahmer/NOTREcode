import { Context, Effect, type Schema } from 'effect'

/**
 * Where a call that is cut while it runs leaves what it had until then, in the shape of its own result. The turn that cut
 * it keeps that with the call. A call leaves it after its work ended, and outside an agent's turn it goes nowhere.
 */
export const OutputSoFar = Context.Reference<(output: Schema.Json) => Effect.Effect<void>>('notrecode/OutputSoFar', {
  defaultValue: () => () => Effect.void,
})
