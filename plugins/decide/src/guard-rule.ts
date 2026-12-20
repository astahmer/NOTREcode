import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Schema } from 'effect'
import { DecideUndecided, decideAsk, type DecideOutcome } from './contracts.ts'

const Verdict = Schema.Struct({
  guardId: Schema.String,
  revision: Schema.Int,
  status: Schema.Literals(['met', 'unmet', 'unknown']),
  residual: Schema.Array(Schema.String),
  unresolved: Schema.Array(Schema.String),
})
const decodeVerdict = Schema.decodeUnknownEffect(Verdict)

const unreadable = (guardId: string, why: string) =>
  new DecideUndecided({
    message: `guard ${guardId} cannot be read: ${why}`,
    hint: 'Name a guard `notre guards list` prints, load the guards built-in, or drop guardId to let the rules and the judge decide.',
  })

const evaluate = (guardId: string) =>
  Kernel.use(kernel => kernel.invokeEncoded('guards.eval', { id: guardId })).pipe(
    Effect.mapError(error => unreadable(guardId, error._tag === 'OperationFailed' ? JSON.stringify(error.error) : error.message)),
    Effect.flatMap(output => Effect.mapError(decodeVerdict(output), error => unreadable(guardId, error.message))),
  )

/**
 * Plan 32 G5: a caller that names `guardId` is answered from the guard's verdict before the evidence rules, Jev or the
 * judge turn, with no HTTP call and no model. `unknown` is never a verdict (G8): it falls through to the rest of the
 * chain, which the caller asked for by calling `decide.ask`.
 */
export const guardContribution = (input: { readonly rules: boolean }) =>
  contribute(decideAsk).around({
    name: 'guard',
    band: 'outermost',
    before: input.rules ? ['decide/rule'] : [],
    wrap: next =>
      Effect.fn('decide guard')(function* (input) {
        if (input.guardId === undefined) return yield* next(input)
        const verdict = yield* evaluate(input.guardId)
        const named = `guard ${verdict.guardId} r${verdict.revision}`
        if (verdict.status === 'unknown') {
          yield* Effect.annotateCurrentSpan({ guard: 'unknown', why: verdict.unresolved.join('; ') })

          return yield* next(input)
        }

        return {
          verdict: verdict.status === 'met' ? 'pass' : 'fail',
          reason: verdict.status === 'met' ? `${named} is met` : `${named} is unmet: ${verdict.residual.slice(0, 5).join('; ')}`,
          decidedBy: 'decide/guard',
          model: null,
          costMicros: 0,
        } satisfies DecideOutcome
      }),
  })
