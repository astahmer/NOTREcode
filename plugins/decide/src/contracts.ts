import { defineOperation } from '@notrecode/kernel/operation'
import { ModelError, ModelId } from '@notrecode/models/contracts'
import { DecisionVerdict, decisionAskId } from '@notrecode/runtime-contracts/decision-advice'
import { Schema } from 'effect'

/**
 * The decision seam: one yes-or-no question against written criteria and the evidence for it, answered with a verdict
 * and a reason. A plan step's `Judge` condition asks through it instead of letting the agent that did the work grade
 * itself; anything else that needs a judgement (a review gate, a rollout analysis) calls the same operation.
 *
 * The default judge is a separate model turn (`decide/judge-turn`): it reads only what the caller passes, so it never
 * sees the working context and cannot be talked into agreeing. A plugin replaces it with a cheaper adapter — a
 * classifier API, a rules engine, a dedicated judge model — by contributing an `impl` that overrides that name:
 *
 * ```ts
 * contribute(decideAsk).impl({ name: 'jev', overrides: ['decide/judge-turn'], run: askJev })
 * ```
 */

/** A sentence, not a filler: a criterion, a reason and a question each carry a few words. */
const Statement = (maxLength: number) => Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength))

/** No model answers this installation's judge, and none could be recommended. */
export class DecideNotConfigured extends Schema.TaggedError<DecideNotConfigured>()('DecideNotConfigured', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The judge answered in a shape the seam cannot read (no verdict, a verdict outside the advice contract's two, nothing at all). */
export class DecideRefused extends Schema.TaggedError<DecideRefused>()('DecideRefused', {
  /** What the judge actually answered, bounded. */
  answer: Schema.String,
  reason: Schema.Literals(['empty', 'unreadable', 'unknown-verdict']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** No rule decided, no classifier answered, and the model fallback is off: the seam says so instead of spending a turn. */
export class DecideUndecided extends Schema.TaggedError<DecideUndecided>()('DecideUndecided', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const DecideError = Schema.Union([DecideNotConfigured, DecideRefused, DecideUndecided, ModelError])
type DecideError = typeof DecideError.Type

export const DecideOutcome = Schema.Struct({
  /** What the judge answered: declared once in the advice contract, which every caller reads it through. */
  verdict: DecisionVerdict,
  /** Why, in the judge's words: what it read and what decided it. */
  reason: Statement(4_000),
  /** The implementation that decided (`decide/rule`, `decide/jev`, `decide/judge-turn`, or the adapter a plugin contributed), so a verdict is traceable. */
  decidedBy: Schema.String,
  /** The model that answered, when the implementation is a model turn. */
  model: Schema.NullOr(Schema.String),
  /** What the call spent, in micro-dollars; 0 for an implementation that calls no model. */
  costMicros: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type DecideOutcome = typeof DecideOutcome.Type

export const decideAsk = defineOperation({
  id: decisionAskId,
  kind: 'mutation',
  description:
    'Asks a judge whether a question holds against written criteria and the evidence passed with it, and returns `verdict` (pass or fail) plus `reason`. The default judge is a separate model turn that reads only `question`, `criteria` and `evidence` — never the working thread — so whoever did the work cannot grade it; a plugin may replace it with another adapter (`decide.ask` is a seam, its implementations are contributions). It spends model tokens on the cheapest available model unless `model` names one. Runs only when the user asked or a plan step’s `Judge` condition calls for it.',
  input: Schema.Struct({
    question: Statement(2_000).annotate({ description: 'What must be decided, in one question a yes or no answers.' }),
    criteria: Statement(4_000).annotate({ description: 'The conditions a pass requires, each concrete and checkable.' }),
    evidence: Schema.optionalKey(Statement(20_000)).annotate({ description: 'What to judge: commands and their output, a diff, a receipt id.' }),
    guardId: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          'A stored guard (guards.eval) to answer from first, with no model: met passes, unmet fails with its residual, unknown falls through to the judge. A guard that cannot be read is refused.',
      }),
    ),
    model: Schema.optionalKey(ModelId).annotate({
      description: 'The model this call judges with; defaults to the installation’s configured or cheapest model.',
    }),
  }),
  output: DecideOutcome,
  error: DecideError,
})

export const operations = [decideAsk] as const
