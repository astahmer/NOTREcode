import { invoke } from '@notrecode/kernel/kernel-service'
import { runsRecover } from './contracts.ts'

export type { ApprovalDecision } from './approval.ts'
export { type ApprovalGrantsShape, makeApprovalGrants } from './approval-grants.ts'
export {
  ActivityTimedOut,
  JournalError,
  RunWaits,
  RunDetail,
  RunEventBody,
  RunState,
  RunStates,
  RunSummary,
  runsApprove,
  runsAsked,
  runsDecideMany,
  runsChildren,
  runsCompensate,
  runsSkip,
  runsTimeline,
  runsRecord,
  runsDiffRecords,
  runsReplay,
  runsFork,
  runsPrune,
  runsStorage,
  RunRecord,
  SkipRejected,
  TimelineEntry,
  runsCancel,
  runsGet,
  runsFence,
  runsLease,
  runsKinds,
  runsList,
  runsPause,
  runsRecover,
  runsDriving,
  runsReject,
  runsResume,
  runsRetry,
  runsSignal,
  runsStart,
  runsWatch,
  WaitOutcome,
} from './contracts.ts'
export { runsChangedSince } from './changed-since.ts'
export { runsCountByKind } from './count-by-kind.ts'
export { runsHandedOver, runsHandover, runsTakeOver } from '@notrecode/runtime-contracts/run-handover'
export { runsRested } from './rested.ts'
export * from './authoring.ts'
export { runsPlugin, type RunsOptions } from './runs-plugin.ts'
export { runsArchiveSteps, runsCompactDatabase, runsReclaimSpace, runsStoreLists } from './storage-contracts.ts'

/** Call once at boot, forked: resumes every run a crash or restart left queued or running, and reports drifted ones. */
export const recoverRuns = (options: { readonly concurrency?: number } = {}) => invoke(runsRecover, options)
