import { Match, Schema } from 'effect'
import type { PullRequestActionOutput } from '../../contracts/pull-request-action-contract.ts'
import type { PullRequestReviewOutput } from '../../contracts/pull-request-review-contracts.ts'
import { MergeMethod } from '../../domain/forge-capabilities.ts'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import type { MergeStatus } from '../../domain/pull-request-detail.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestStatusLine } from '../components/pull-request-status-line.ts'

export type PullRequestActionControl = 'ready' | 'merge' | 'fix' | 'resolve' | 'status' | 'enable-auto-merge' | 'auto-merge-armed'

export interface HandoffThread {
  readonly threadId: string
  readonly title: string | null
  readonly linkedCount: number
}

// oxlint-disable-next-line antislop/no-export-bag -- the action state seam: the actions menu, action view, auto-merge and detail panel and action tests share its state, outcomes, words and dialog helpers
export const pullRequestActionControlOf = (facts: {
  readonly status: PullRequestStatusLine
  readonly mergeStatus: MergeStatus
  readonly headSha: string
  readonly handoff: HandoffThread | null
}): PullRequestActionControl => {
  switch (facts.status.action) {
    case 'ready':
      return 'ready'
    case 'merge':
      return facts.mergeStatus !== 'blocked' && facts.headSha !== '' ? 'merge' : 'status'
    case 'fix':
      return facts.handoff === null ? 'status' : 'fix'
    case 'resolve':
      return facts.handoff === null ? 'status' : 'resolve'
    case 'none':
      return 'status'
  }
}

const PullRequestActionRunning = Schema.Literals([
  'ready',
  'merge',
  'handoff',
  'close',
  'reopen',
  'enable-auto-merge',
  'disable-auto-merge',
  'delete-branch',
  'revert',
])
type PullRequestActionRunning = typeof PullRequestActionRunning.Type

const writeFailures = {
  HeadMoved: { headSha: Schema.String },
  Refused: { message: Schema.String },
  Failed: { message: Schema.String },
} as const

export const PullRequestWriteFailure = Schema.TaggedUnion(writeFailures)
export type PullRequestWriteFailure = typeof PullRequestWriteFailure.Type

const actionFailures = {
  HeadMoved: writeFailures.HeadMoved,
  Refused: writeFailures.Refused,
  Failed: { message: Schema.String, unknown: Schema.Boolean },
} as const

export const PullRequestActionOutcome = Schema.TaggedUnion({
  MarkedReady: {},
  Merged: {},
  Closed: {},
  Reopened: {},
  AutoMergeEnabled: {},
  AutoMergeDisabled: {},
  BranchDeleted: {},
  RevertOpened: {},
  ...actionFailures,
  HandedOff: { threadTitle: Schema.NullOr(Schema.String) },
})
export type PullRequestActionOutcome = typeof PullRequestActionOutcome.Type

export const PullRequestActionState = Schema.Struct({
  running: Schema.NullOr(PullRequestActionRunning),
  outcome: Schema.NullOr(PullRequestActionOutcome),
  lastAction: Schema.NullOr(PullRequestAction),
})
export type PullRequestActionState = typeof PullRequestActionState.Type

export const idlePullRequestActionState: PullRequestActionState = { running: null, outcome: null, lastAction: null }

export const startedPullRequestAction = (action: PullRequestAction): PullRequestActionState => ({
  running: action._tag,
  outcome: null,
  lastAction: action,
})

export const writeFailureOf = (
  output: Exclude<PullRequestActionOutput | PullRequestReviewOutput, { readonly _tag: 'Done' | 'HeldInPendingReview' | 'Unconfirmed' }>,
): PullRequestWriteFailure => {
  return Match.value(output).pipe(
    Match.tag('HeadMoved', output => ({ _tag: 'HeadMoved', headSha: output.headSha }) as const),
    Match.tag('NotPermitted', 'Blocked', 'NotFound', 'UnsupportedHost', output => ({ _tag: 'Refused', message: output.message }) as const),
    Match.tag('SignInRequired', output => ({ _tag: 'Failed', message: `${output.message}. ${output.hint}` }) as const),
    Match.tag('ForgeRequestFailed', output => ({ _tag: 'Failed', message: `${output.forgeName} could not do it: ${output.message}` }) as const),
    Match.exhaustive,
  )
}

const unknownResultOf = (output: PullRequestActionOutput | PullRequestReviewOutput): boolean =>
  output._tag === 'ForgeRequestFailed' && 'unknown' in output && output.unknown === true

export const outcomeOfPullRequestActionOutput = (action: PullRequestAction, output: PullRequestActionOutput): PullRequestActionOutcome => {
  if (output._tag !== 'Done') {
    const failure = writeFailureOf(output)
    return failure._tag === 'Failed' ? ({ ...failure, unknown: unknownResultOf(output) } as const) : failure
  }
  return Match.valueTags(action, {
    merge: () => {
      return { _tag: 'Merged' } as const
    },
    close: () => {
      return { _tag: 'Closed' } as const
    },
    reopen: () => {
      return { _tag: 'Reopened' } as const
    },
    ready: () => {
      return { _tag: 'MarkedReady' } as const
    },
    'enable-auto-merge': () => {
      return { _tag: 'AutoMergeEnabled' } as const
    },
    'disable-auto-merge': () => {
      return { _tag: 'AutoMergeDisabled' } as const
    },
    'delete-branch': () => {
      return { _tag: 'BranchDeleted' } as const
    },
    revert: () => {
      return { _tag: 'RevertOpened' } as const
    },
  })
}

const actionSuccessWords = {
  ready: 'Marked ready for review',
  merge: 'Merged',
  close: 'Pull request closed',
  reopen: 'Pull request reopened',
  'enable-auto-merge': 'Auto-merge enabled',
  'disable-auto-merge': 'Auto-merge disabled',
  'delete-branch': 'Branch deleted',
  revert: 'Revert pull request opened',
} satisfies Readonly<Record<PullRequestAction['_tag'], string>>

const actionFailureWords = {
  ready: 'Could not mark this ready for review',
  merge: 'Could not merge this pull request',
  close: 'Could not close this pull request',
  reopen: 'Could not reopen this pull request',
  'enable-auto-merge': 'Could not turn on auto-merge',
  'disable-auto-merge': 'Could not turn off auto-merge',
  'delete-branch': 'Could not delete this branch',
  revert: 'Could not open a revert pull request',
} satisfies Readonly<Record<PullRequestAction['_tag'], string>>

export const pullRequestActionSuccessWords = (action: PullRequestAction): string => actionSuccessWords[action._tag]

export const pullRequestActionFailureWords = (action: PullRequestAction): string => actionFailureWords[action._tag]

export const isNewPullRequestAction = (action: PullRequestAction): boolean =>
  action._tag === 'enable-auto-merge' || action._tag === 'disable-auto-merge' || action._tag === 'delete-branch' || action._tag === 'revert'

export const failureMessageOfPullRequestActionOutput = (output: PullRequestActionOutput): string | null => {
  if (output._tag === 'Done') {
    return null
  }
  const failure = writeFailureOf(output)
  return failure._tag === 'HeadMoved' ? 'the head commit moved' : failure.message
}

export const settledPullRequestAction = (
  state: PullRequestActionState,
  action: PullRequestAction,
  output: PullRequestActionOutput,
): PullRequestActionState => ({
  ...state,
  running: null,
  outcome: outcomeOfPullRequestActionOutput(action, output),
})

export const failedPullRequestAction = (state: PullRequestActionState, message: string, unknown: boolean): PullRequestActionState => ({
  ...state,
  running: null,
  outcome: { _tag: 'Failed', message, unknown },
})

export const MergeDialogState = Schema.Struct({
  pullRequest: PullRequestTarget,
  number: Schema.Int,
  title: Schema.String,
  baseBranch: Schema.String,
  headBranch: Schema.String,
  headSha: Schema.NonEmptyString,
  methods: Schema.Array(MergeMethod),
  method: MergeMethod,
  submitting: Schema.Boolean,
})
export type MergeDialogState = typeof MergeDialogState.Type

export const initialMergeMethod = (methods: ReadonlyArray<MergeMethod>, defaultMethod: MergeMethod | null): MergeMethod | null =>
  defaultMethod !== null && methods.includes(defaultMethod) ? defaultMethod : (methods[0] ?? null)

export const openedMergeDialog = (facts: {
  readonly pullRequest: PullRequestTarget
  readonly number: number
  readonly title: string
  readonly baseBranch: string
  readonly headBranch: string
  readonly headSha: string
  readonly methods: ReadonlyArray<MergeMethod>
  readonly defaultMethod: MergeMethod | null
}): MergeDialogState | null => {
  const method = initialMergeMethod(facts.methods, facts.defaultMethod)
  return method === null || facts.headSha === ''
    ? null
    : {
        pullRequest: facts.pullRequest,
        number: facts.number,
        title: facts.title,
        baseBranch: facts.baseBranch,
        headBranch: facts.headBranch,
        headSha: facts.headSha,
        methods: facts.methods,
        method,
        submitting: false,
      }
}

export const mergeActionOfDialog = (dialog: MergeDialogState): PullRequestAction =>
  PullRequestAction.cases.merge.make({ method: dialog.method, expectedHeadSha: dialog.headSha })

interface HandoffButtonText {
  readonly label: string
  readonly tip: string
}

export const handoffButtonText = (control: 'fix' | 'resolve', thread: HandoffThread): HandoffButtonText => {
  const verb = control === 'fix' ? 'Fix checks' : 'Resolve conflicts'
  const named = thread.title === null ? 'this thread' : `“${thread.title}”`
  const label = thread.linkedCount > 1 && thread.title !== null ? `${verb} in “${thread.title}”` : verb
  const among = thread.linkedCount > 1 ? `, the most recently linked of ${thread.linkedCount} threads` : ''
  return { label, tip: `Puts a prompt in the message box of ${named}${among}, for you to review and send` }
}
