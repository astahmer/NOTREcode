import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Schema } from 'effect'
import { DecideUndecided, decideAsk, type DecideOutcome } from './contracts.ts'

const Consulted = Schema.Struct({
  verdict: Schema.Struct({
    guardId: Schema.String,
    revision: Schema.Int,
    status: Schema.Literals(['met', 'unmet', 'unknown']),
    residual: Schema.Array(Schema.String),
    unresolved: Schema.Array(Schema.String),
    evidenceHash: Schema.String,
  }),
  trusted: Schema.Boolean,
  memo: Schema.NullOr(Schema.Struct({ verdict: Schema.Literals(['pass', 'fail']), reason: Schema.String })),
})
const decodeConsulted = Schema.decodeUnknownEffect(Consulted)

const unreadable = (guardId: string, why: string) =>
  new DecideUndecided({
    message: `guard ${guardId} cannot be read: ${why}`,
    hint: 'Name a guard `notre guards list` prints, load the guards built-in, or drop guardId to let the rules and the judge decide.',
  })

const consult = (input: { readonly guardId: string; readonly questionHash: string }) =>
  Kernel.use(kernel => kernel.invokeEncoded('guards.consult', { id: input.guardId, questionHash: input.questionHash })).pipe(
    Effect.mapError(error => unreadable(input.guardId, error._tag === 'OperationFailed' ? JSON.stringify(error.error) : error.message)),
    Effect.flatMap(output => Effect.mapError(decodeConsulted(output), error => unreadable(input.guardId, error.message))),
  )

/** The judge's answer goes in the guard's journal; a journal that cannot be written never changes the answer. */
const observe = (input: { readonly consulted: typeof Consulted.Type; readonly questionHash: string; readonly outcome: DecideOutcome }) =>
  Kernel.use(kernel =>
    kernel.invokeEncoded('guards.observe', {
      id: input.consulted.verdict.guardId,
      revision: input.consulted.verdict.revision,
      evidenceHash: input.consulted.verdict.evidenceHash,
      questionHash: input.questionHash,
      status: input.consulted.verdict.status,
      judge: input.outcome.verdict,
      reason: input.outcome.reason,
    }),
  ).pipe(
    Effect.asVoid,
    Effect.catch(error => Effect.annotateCurrentSpan({ guardJournal: error._tag })),
  )

/**
 * Plan 32 G5: a caller that names `guardId` is answered from the guard's verdict before the evidence rules, Jev or the
 * judge turn, with no HTTP call and no model. `unknown` is never a verdict (G8), and a compiled guard its fixtures did
 * not prove is not trusted (G7): both fall through to the rest of the chain, which the caller asked for by calling
 * `decide.ask`. That answer is journaled beside the guard, and the same question at the same evidence is answered
 * from the journal next time.
 */
export const guardContribution = (input: { readonly rules: boolean }) =>
  contribute(decideAsk).around({
    name: 'guard',
    band: 'outermost',
    before: input.rules ? ['decide/rule'] : [],
    wrap: next =>
      Effect.fn('decide guard')(function* (input) {
        if (input.guardId === undefined) return yield* next(input)
        const questionHash = ContentHash.long(JSON.stringify([input.question, input.criteria, input.evidence ?? null, input.model ?? null]))
        const consulted = yield* consult({ guardId: input.guardId, questionHash })
        const verdict = consulted.verdict
        const named = `guard ${verdict.guardId} r${verdict.revision}`
        if (verdict.status === 'unknown' || !consulted.trusted) {
          if (consulted.memo !== null) return { ...consulted.memo, decidedBy: 'decide/guard-memo', model: null, costMicros: 0 } satisfies DecideOutcome
          yield* Effect.annotateCurrentSpan({ guard: verdict.status, trusted: consulted.trusted, why: verdict.unresolved.join('; ') })
          const outcome = yield* next(input)
          yield* observe({ consulted, questionHash, outcome })

          return outcome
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
