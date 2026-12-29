import { Schema } from 'effect'
import type { ForgeAction } from '../../domain/forge-capabilities.ts'
import { isCommentBody } from '../../domain/pull-request-review.ts'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import type { PullRequestState } from '../../domain/pull-request.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'

export const CloseReopenAction = Schema.Literals(['close', 'reopen'])
export type CloseReopenAction = typeof CloseReopenAction.Type

export const CloseReopenState = Schema.TaggedUnion({
  Commenting: { action: CloseReopenAction, pullRequest: PullRequestTarget },
  Acting: {
    action: CloseReopenAction,
    pullRequest: PullRequestTarget,
    commentPosted: Schema.Boolean,
    failure: Schema.NullOr(Schema.String),
    awaitingRead: Schema.Boolean,
  },
  Failed: {
    action: CloseReopenAction,
    pullRequest: PullRequestTarget,
    commentPosted: Schema.Boolean,
    message: Schema.String,
  },
})
export type CloseReopenState = typeof CloseReopenState.Type

// oxlint-disable-next-line antislop/no-export-bag -- the close or reopen seam: the detail panel and view, conversation view and review tests share its action kinds, state schema, labels, buttons and read settlement
export const closeReopenPullRequestAction = (action: CloseReopenAction): PullRequestAction =>
  action === 'close' ? PullRequestAction.cases.close.make({}) : PullRequestAction.cases.reopen.make({})

export const closeReopenIsRunning = (state: CloseReopenState | null): boolean => state !== null && state._tag !== 'Failed'

export const closeReopenOfferOf = (state: PullRequestState, permitted: ReadonlyArray<ForgeAction>): CloseReopenAction | null => {
  if (state === 'merged') {
    return null
  }
  if (state === 'closed') {
    return permitted.includes('reopen') ? 'reopen' : null
  }
  return permitted.includes('close') ? 'close' : null
}

export const closeReopenLabel = (action: CloseReopenAction, withComment: boolean): string =>
  action === 'close' ? (withComment ? 'Close with comment' : 'Close pull request') : withComment ? 'Reopen with comment' : 'Reopen pull request'

export const closeReopenBusyLabel = (action: CloseReopenAction): string => (action === 'close' ? 'Closing…' : 'Reopening…')

export const closeReopenPastTense = (action: CloseReopenAction): string => (action === 'close' ? 'closed' : 'reopened')

export const closeReopenFailureText = (action: CloseReopenAction, commentPosted: boolean, reason: string): string => {
  const base = commentPosted
    ? `Your comment was posted, but the pull request could not be ${closeReopenPastTense(action)}: ${reason}`
    : `The pull request could not be ${closeReopenPastTense(action)}: ${reason}`
  return /[.!?]$/u.test(base) ? base : `${base}.`
}

export const closeReopenFailureOf = (
  state: CloseReopenState | null,
): {
  readonly action: CloseReopenAction
  readonly pullRequest: PullRequestTarget
  readonly commentPosted: boolean
  readonly message: string
  readonly busy: boolean
} | null => {
  if (state === null) {
    return null
  }
  if (state._tag === 'Failed') {
    return { action: state.action, pullRequest: state.pullRequest, commentPosted: state.commentPosted, message: state.message, busy: false }
  }
  if (state._tag === 'Acting' && state.failure !== null) {
    return { action: state.action, pullRequest: state.pullRequest, commentPosted: state.commentPosted, message: state.failure, busy: true }
  }
  return null
}

export const closeReopenAfterRead = (state: CloseReopenState | null, offered: CloseReopenAction | null | undefined): CloseReopenState | null => {
  if (state === null) {
    return null
  }
  if (state._tag === 'Failed') {
    return offered !== undefined && state.action !== offered ? null : state
  }
  if (state._tag === 'Acting' && state.awaitingRead) {
    return null
  }
  return state
}

export const closeReopenClickAccepted = (options: {
  readonly state: CloseReopenState | null
  readonly action: CloseReopenAction
  readonly comment: string | null
  readonly commentTaskRunning: boolean
  readonly commentUnanswered: boolean
  readonly actionRunning?: boolean
}): boolean => {
  if (closeReopenIsRunning(options.state) || options.actionRunning === true) {
    return false
  }
  if (options.comment !== null) {
    return isCommentBody(options.comment) && !options.commentTaskRunning && !options.commentUnanswered
  }
  if (options.commentTaskRunning) {
    return false
  }
  const retryPosted = options.state?._tag === 'Failed' && options.state.action === options.action && options.state.commentPosted
  return retryPosted || !options.commentUnanswered
}
