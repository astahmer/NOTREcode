import { Schema } from 'effect'

/** What a waiting body does with a rejection: fail the run (default) or return it to the body. */
export const ApprovalMode = Schema.Literals(['fail', 'return'])
export type ApprovalMode = typeof ApprovalMode.Type

/**
 * How far an approval reaches past its one call: `thread` lets the same tool run unasked in that thread's later turns,
 * `prefix` lets a command that starts with the same words as this call's `command` run unasked there.
 */
export const ApprovalRemember = Schema.Literals(['thread', 'prefix'])
export type ApprovalRemember = typeof ApprovalRemember.Type

/** A human's answer to a persisted approval wait, journaled so a replay returns it instead of asking again. */
export const ApprovalDecision = Schema.Union([
  Schema.TaggedStruct('Approved', { by: Schema.String, remember: Schema.optionalKey(ApprovalRemember) }),
  Schema.TaggedStruct('Rejected', { by: Schema.String, reason: Schema.optionalKey(Schema.String) }),
])
export type ApprovalDecision = typeof ApprovalDecision.Type
