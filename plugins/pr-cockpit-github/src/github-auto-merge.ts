import { Effect, Option, Schema } from 'effect'
import type { MergeMethod } from '@notrecode/pr-cockpit/domain/forge-capabilities'
import type { PullRequestActionResult } from '@notrecode/pr-cockpit/domain/pull-request-action'
import type { PullRequestTarget } from '@notrecode/pr-cockpit/domain/pull-request-target'
import type { ForgeError, ForgePullRequestNotFound } from '@notrecode/pr-cockpit/forge'
import type { GitHubActionPullRequest, GitHubActionRefusal } from './github-pull-request-actions.ts'
import { gitHubMergeMethods, resultOfGitHubRefusal } from './github-pull-request-actions.ts'
import type { GitHubGraphqlVariables } from './github-port.ts'

export const GITHUB_ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION = `mutation PrCockpitEnablePullRequestAutoMerge($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod, expectedHeadOid: $expectedHeadOid }) { pullRequest { autoMergeRequest { mergeMethod } } }
}`

export const GITHUB_DISABLE_PULL_REQUEST_AUTO_MERGE_MUTATION = `mutation PrCockpitDisablePullRequestAutoMerge($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { autoMergeRequest { mergeMethod } } }
}`

const GitHubAutoMergeRequestData = Schema.NullOr(Schema.Struct({ mergeMethod: Schema.Literals(['MERGE', 'SQUASH', 'REBASE']) }))
const GitHubAutoMergePullRequestData = Schema.NullOr(Schema.Struct({ autoMergeRequest: GitHubAutoMergeRequestData }))

const GitHubEnableAutoMergeData = Schema.Struct({
  enablePullRequestAutoMerge: Schema.NullOr(Schema.Struct({ pullRequest: GitHubAutoMergePullRequestData })),
})

const GitHubDisableAutoMergeData = Schema.Struct({
  disablePullRequestAutoMerge: Schema.NullOr(Schema.Struct({ pullRequest: GitHubAutoMergePullRequestData })),
})

const decodeEnableData = Schema.decodeUnknownOption(GitHubEnableAutoMergeData)
const decodeDisableData = Schema.decodeUnknownOption(GitHubDisableAutoMergeData)

type GitHubAutoMergeMutationOutcome = { readonly _tag: 'Accepted'; readonly data: unknown } | Exclude<GitHubActionRefusal, { readonly _tag: 'NotFound' }>

export interface GitHubAutoMergeContext {
  readonly readActionTarget: (pullRequest: PullRequestTarget) => Effect.Effect<GitHubActionPullRequest, ForgeError | ForgePullRequestNotFound>
  readonly runMutation: (
    pullRequest: PullRequestTarget,
    what: { readonly name: string; readonly lost: string },
    mutation: string,
    variables: GitHubGraphqlVariables,
    accepted: (data: typeof Schema.Json.Type) => boolean,
  ) => Effect.Effect<GitHubAutoMergeMutationOutcome, ForgeError | ForgePullRequestNotFound>
}

export interface GitHubAutoMergeEnable {
  readonly method: MergeMethod
  readonly expectedHeadSha: string
}

const blocked = (message: string): PullRequestActionResult => ({ _tag: 'Blocked', message })

export const enableGitHubAutoMerge = Effect.fn('github auto merge enable')(function* (
  context: GitHubAutoMergeContext,
  pullRequest: PullRequestTarget,
  action: GitHubAutoMergeEnable,
): Effect.fn.Return<PullRequestActionResult, ForgeError | ForgePullRequestNotFound> {
  const found = yield* context.readActionTarget(pullRequest)
  if (found.headRefOid !== action.expectedHeadSha) {
    return { _tag: 'HeadMoved', headSha: found.headRefOid } satisfies PullRequestActionResult
  }
  if (found.state === 'MERGED') {
    return blocked(`${pullRequest.repository}#${pullRequest.number} is already merged.`)
  }
  if (found.state === 'CLOSED') {
    return blocked(`${pullRequest.repository}#${pullRequest.number} is closed: reopen it before enabling auto-merge.`)
  }
  if (found.isDraft) {
    return blocked(`${pullRequest.repository}#${pullRequest.number} is a draft: mark it ready for review before enabling auto-merge.`)
  }
  const mergeMethod = gitHubMergeMethods[action.method]
  if (found.autoMergeRequest?.mergeMethod === mergeMethod) {
    return { _tag: 'Done' } satisfies PullRequestActionResult
  }
  const outcome = yield* context.runMutation(
    pullRequest,
    { name: 'enable auto-merge', lost: 'enabling auto-merge for' },
    GITHUB_ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION,
    { pullRequestId: found.id, mergeMethod, expectedHeadOid: action.expectedHeadSha },
    data => Option.exists(decodeEnableData(data), answer => answer.enablePullRequestAutoMerge !== null),
  )
  if (outcome._tag === 'Accepted') {
    return { _tag: 'Done' } satisfies PullRequestActionResult
  }
  if (outcome._tag === 'Forbidden') {
    return resultOfGitHubRefusal(outcome)
  }
  // GitHub's reason for a moved head is only words.
  const after = yield* context.readActionTarget(pullRequest)

  return after.headRefOid === action.expectedHeadSha
    ? resultOfGitHubRefusal(outcome)
    : ({ _tag: 'HeadMoved', headSha: after.headRefOid } satisfies PullRequestActionResult)
})

export const disableGitHubAutoMerge = Effect.fn('github auto merge disable')(function* (
  context: GitHubAutoMergeContext,
  pullRequest: PullRequestTarget,
): Effect.fn.Return<PullRequestActionResult, ForgeError | ForgePullRequestNotFound> {
  const found = yield* context.readActionTarget(pullRequest)
  if (found.state === 'MERGED') {
    return blocked(`${pullRequest.repository}#${pullRequest.number} is already merged.`)
  }
  if ((found.autoMergeRequest ?? null) === null) {
    return { _tag: 'Done' } satisfies PullRequestActionResult
  }
  const outcome = yield* context.runMutation(
    pullRequest,
    { name: 'disable auto-merge', lost: 'disabling auto-merge for' },
    GITHUB_DISABLE_PULL_REQUEST_AUTO_MERGE_MUTATION,
    { pullRequestId: found.id },
    data => Option.exists(decodeDisableData(data), answer => answer.disablePullRequestAutoMerge !== null),
  )

  return outcome._tag === 'Accepted' ? ({ _tag: 'Done' } satisfies PullRequestActionResult) : resultOfGitHubRefusal(outcome)
})
