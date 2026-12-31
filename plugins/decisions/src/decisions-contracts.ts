import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const VerdictSchema = Schema.Union([
  Schema.TaggedStruct('Allow', {}),
  Schema.TaggedStruct('Defer', {}),
  Schema.TaggedStruct('Ask', { reason: Schema.String }),
  Schema.TaggedStruct('Deny', { reason: Schema.String }),
])

export const DecisionEntry = Schema.Struct({
  /** Monotonic within one ring; tells whether entries were dropped between two reads. */
  sequence: Count,
  at: Count,
  operationId: Schema.String,
  contribution: Schema.String,
  verdict: VerdictSchema,
  correlationId: Schema.String,
  /** Set on an `Allow` that admitted an `Ask` because of an approval: the approver, or `envelope:<id>` for an approval envelope. */
  approvedBy: Schema.optionalKey(Schema.String),
})
export type DecisionEntry = typeof DecisionEntry.Type

export const decisionsRecent = defineOperation({
  id: 'decisions.recent',
  kind: 'query',
  exposure: ['default'],
  description:
    'The most recent guard verdicts (`deny`, `ask`, `defer`, and calls admitted by a permission with `approvedBy`), newest last, with the contribution that gave them.',
  input: Schema.Struct({ limit: Schema.optionalKey(Count) }),
  output: Schema.Struct({ entries: Schema.Array(DecisionEntry) }),
})

/** The decision-log operations a CLI may call: what `notre ops list` shows for it. */
export const decisionsOperations = [decisionsRecent] as const
