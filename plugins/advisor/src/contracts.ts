import { defineOperation } from '@notrecode/kernel/operation'
import { ModelError, ModelId } from '@notrecode/models/contracts'
import { ReadError } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** No advisor model is set, or the caller passed none and the installation configures none. */
export class AdvisorNotConfigured extends Schema.TaggedError<AdvisorNotConfigured>()('AdvisorNotConfigured', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const advisorAsk = defineOperation({
  id: 'advisor.ask',
  kind: 'mutation',
  description:
    'Ask a second model for a review or an opinion on the current step of a thread: it reads a bounded excerpt of the thread and the question, and answers in text. Spends tokens on the configured advisor model (budgets apply); runs only when the person or the agent turn asked.',
  input: Schema.Struct({
    threadId: Schema.String,
    question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)),
    /** An advisor for this call only; defaults to `plugins.builtin.advisor.config.model`. */
    model: Schema.optionalKey(ModelId),
  }),
  output: Schema.Struct({
    advice: Schema.String,
    /** The model that answered, which differs from the requested one after a fallback. */
    model: Schema.String,
    inputTokens: Count,
    outputTokens: Count,
    costMicros: Count,
    /** Messages quoted in the excerpt the advisor read. */
    excerptMessages: Count,
  }),
  // The excerpt read and the model call keep their own tags: a missing thread stays ThreadNotFound, a refusal ModelError.
  error: Schema.Union([AdvisorNotConfigured, ModelError, ReadError]),
})

export const operations = [advisorAsk] as const
