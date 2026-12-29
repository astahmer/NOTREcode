import { Match, Schema } from 'effect'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import { PullRequestTarget, samePullRequestTarget } from '../../domain/pull-request-target.ts'

// oxlint-disable-next-line antislop/no-export-bag -- the running action ledger: the detail panel remembers and looks up one running action per pull request, and the action tests drive the same state changes
export const samePullRequestAction = (left: PullRequestAction, right: PullRequestAction): boolean => {
  if (left._tag !== right._tag) {
    return false
  }
  return Match.valueTags(left, {
    merge: left => right._tag === left._tag && left.method === right.method && left.expectedHeadSha === right.expectedHeadSha,
    'enable-auto-merge': left => right._tag === left._tag && left.method === right.method && left.expectedHeadSha === right.expectedHeadSha,
    'delete-branch': left => right._tag === 'delete-branch' && left.expectedHeadSha === right.expectedHeadSha,
    ready: () => true,
    close: () => true,
    reopen: () => true,
    'disable-auto-merge': () => true,
    revert: () => true,
  })
}

export const RunningPullRequestAction = Schema.Struct({
  pullRequest: PullRequestTarget,
  action: PullRequestAction,
})
export type RunningPullRequestAction = typeof RunningPullRequestAction.Type

export const RunningPullRequestActions = Schema.Array(RunningPullRequestAction)
export type RunningPullRequestActions = typeof RunningPullRequestActions.Type

export const initialRunningPullRequestActions: ReadonlyArray<RunningPullRequestAction> = []

export const runningActionFor = (actions: RunningPullRequestActions, pullRequest: PullRequestTarget): PullRequestAction | null =>
  actions.find(each => samePullRequestTarget(each.pullRequest, pullRequest))?.action ?? null

export const rememberRunningAction = (
  actions: RunningPullRequestActions,
  pullRequest: PullRequestTarget,
  action: PullRequestAction,
): RunningPullRequestActions => [...actions.filter(each => !samePullRequestTarget(each.pullRequest, pullRequest)), { pullRequest, action }]

export const forgetRunningAction = (
  actions: RunningPullRequestActions,
  pullRequest: PullRequestTarget,
  action: PullRequestAction,
): RunningPullRequestActions => {
  const index = actions.findIndex(each => samePullRequestTarget(each.pullRequest, pullRequest) && samePullRequestAction(each.action, action))
  return index === -1 ? actions : [...actions.slice(0, index), ...actions.slice(index + 1)]
}
