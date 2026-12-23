/**
 * What a plugin needs to write a durable run body (a run kind, its activities, waits and child runs) without loading the
 * runs engine and its state machine: the engine is a built-in the runtime loads on demand, so a plugin that imports
 * this entry keeps XState out of its own bundle chunk.
 */
export { type ApprovalGrantsShape, makeApprovalGrants } from './approval-grants.ts'
export { runKind } from './run-kind.ts'
export type { RunControl } from './run-control.ts'
export { runChild } from './children.ts'
export { activity, awaitApproval, RunScope, type ActivityOptions } from './run-scope.ts'
export { approvalDigest } from './approval-digest.ts'
export { WaitRequests } from './wait-requests.ts'
export { StepRecords } from './step-records.ts'
export { awaitEvent, awaitTimer } from './waits.ts'
