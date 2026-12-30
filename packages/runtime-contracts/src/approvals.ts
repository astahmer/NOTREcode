import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Strictest first: a project file may move the mode towards `ask`, never away from it. `auto-review` asks no one first:
 * `decide.ask` reviews each call `ask` would park, allows a pass and refuses a fail. `full-access` is the harness-wide
 * "never ask" mode (tools, processes, code mode, MCP callers' writes); `full-auto` is its older name and means the same.
 */
export const approvalModes = ['ask', 'auto-edit', 'auto-review', 'full-auto', 'full-access'] as const
export const ApprovalMode = Schema.Literals(approvalModes)
export type ApprovalMode = typeof ApprovalMode.Type

/** `full-auto` and `full-access` are one mode under two names, so they rank the same. */
const strictness = (mode: ApprovalMode) => (ApprovalModes.isFullAccess(mode) ? approvalModes.indexOf('full-auto') : approvalModes.indexOf(mode))

export class ApprovalModes {
  /** Whether a mode lets every guarded call through unasked: `full-access`, or its alias `full-auto`. */
  static readonly isFullAccess = (mode: string) => mode === 'full-access' || mode === 'full-auto'

  /**
   * Whether a mode a turn read lets its CLI run tools unasked (`ExternalProtocolArgs.fullAccess`). A turn that read no
   * mode does not: an unknown mode asks for nothing, so nothing it starts may run unasked.
   */
  static readonly allowsUnasked = (mode: ApprovalMode | null) => mode !== null && ApprovalModes.isFullAccess(mode)

  /** The one of two modes that asks more; the first when both ask the same. */
  static readonly stricter = (first: ApprovalMode, second: ApprovalMode) => (strictness(second) < strictness(first) ? second : first)
}

/**
 * The default order Shift+Tab and `/permissions` walk (`approvals.cycle`): `auto-review` joins only while
 * `approvals.autoReview.enabled` is true, and `plan` only while a plugin contributes that step (agent-plan).
 */
export const approvalCycleDefault = ['ask', 'auto-edit', 'auto-review', 'plan'] as const

/** When `full-access` joins the cycle: only for a session started in it (default), always, or never. */
const approvalCycleFullAccessValues = ['started-with', 'always', 'never'] as const
export const ApprovalCycleFullAccess = Schema.Literals(approvalCycleFullAccessValues)
export type ApprovalCycleFullAccess = typeof ApprovalCycleFullAccess.Type

/** What `approvals.cycleMode` returns: an approval mode, or the id of a contributed step such as `plan`. */
export const ApprovalCycleMode = Schema.Literals(['ask', 'auto-edit', 'auto-review', 'full-auto', 'full-access', 'plan'] as const)
export type ApprovalCycleMode = typeof ApprovalCycleMode.Type

/** One call a contributed cycle step makes to enter or leave it: an operation id and input with `{threadId}` filled. */
export const ApprovalCycleStepAction = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
export type ApprovalCycleStepAction = typeof ApprovalCycleStepAction.Type

/** A step another plugin adds to the approval cycle (`approvals.cycleSteps`), declared as data next to its operations. */
export const ApprovalCycleStep = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  enter: ApprovalCycleStepAction,
  leave: Schema.optionalKey(ApprovalCycleStepAction),
})
export type ApprovalCycleStep = typeof ApprovalCycleStep.Type

/** The seam another plugin contributes cycle steps to; tools-core reads it and imports no step's plugin. */
const approvalCycleStepsId = 'approvals.cycleSteps'

export const approvalCycleSteps = defineOperation({
  id: approvalCycleStepsId,
  kind: 'query',
  description:
    'The steps plugins contribute to the approval mode cycle (`approvals.cycleMode`), as data: the step id, what it is and the operations that enter and leave it. The `plan` step is contributed by agent-plan; a plugin that is off contributes none. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(ApprovalCycleStep),
})
