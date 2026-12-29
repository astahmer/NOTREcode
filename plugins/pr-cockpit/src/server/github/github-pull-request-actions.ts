import { Schema } from 'effect'
import type { MergeMethod } from '../../domain/forge-capabilities.ts'
import type { PullRequestActionResult } from '../../domain/pull-request-action.ts'
import type { GitHubGraphqlError } from './github-port.ts'

export const GITHUB_PULL_REQUEST_ACTION_TARGET_QUERY = `query PrCockpitPullRequestActionTarget($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id state isDraft headRefOid autoMergeRequest { mergeMethod } } }
}`

export const GITHUB_MARK_PULL_REQUEST_READY_MUTATION = `mutation PrCockpitMarkPullRequestReady($pullRequestId: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) { pullRequest { isDraft } }
}`

/** GitHub refuses the merge when the head moved from `expectedHeadOid`. */
export const GITHUB_MERGE_PULL_REQUEST_MUTATION = `mutation PrCockpitMergePullRequest($pullRequestId: ID!, $expectedHeadOid: GitObjectID!, $mergeMethod: PullRequestMergeMethod!) {
  mergePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid, mergeMethod: $mergeMethod }) { pullRequest { state } }
}`

export const GITHUB_CLOSE_PULL_REQUEST_MUTATION = `mutation PrCockpitClosePullRequest($pullRequestId: ID!) {
  closePullRequest(input: { pullRequestId: $pullRequestId }) { pullRequest { state } }
}`

export const GITHUB_REOPEN_PULL_REQUEST_MUTATION = `mutation PrCockpitReopenPullRequest($pullRequestId: ID!) {
  reopenPullRequest(input: { pullRequestId: $pullRequestId }) { pullRequest { state } }
}`

const GitHubActionPullRequest = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: Schema.Boolean,
  headRefOid: Schema.String,
  autoMergeRequest: Schema.optionalKey(Schema.NullOr(Schema.Struct({ mergeMethod: Schema.Literals(['MERGE', 'SQUASH', 'REBASE']) }))),
})
export type GitHubActionPullRequest = typeof GitHubActionPullRequest.Type

export const GitHubActionTargetData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(GitHubActionPullRequest) })),
})

export const GitHubMarkReadyData = Schema.Struct({
  markPullRequestReadyForReview: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ isDraft: Schema.Boolean })) })),
})

export const GitHubMergeData = Schema.Struct({
  mergePullRequest: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ state: Schema.String })) })),
})

export const GitHubClosePullRequestData = Schema.Struct({
  closePullRequest: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ state: Schema.String })) })),
})

export const GitHubReopenPullRequestData = Schema.Struct({
  reopenPullRequest: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ state: Schema.String })) })),
})

export const gitHubMergeMethods = { merge: 'MERGE', squash: 'SQUASH', rebase: 'REBASE' } as const satisfies Record<MergeMethod, string>

/**
 * How GitHub refused a mutation, from the `errors` it answered: `FORBIDDEN` is the viewer's permissions (or the token's),
 * `NOT_FOUND` a pull request it no longer shows, anything else a refusal with GitHub's reason (`UNPROCESSABLE`: not
 * mergeable, a required review or check, the repository's rules, a head that moved). `null` when it named no reason:
 * the answer is unreadable.
 */
export type GitHubActionRefusal =
  | { readonly _tag: 'Forbidden'; readonly message: string }
  | { readonly _tag: 'NotFound'; readonly message: string }
  | { readonly _tag: 'Refused'; readonly message: string }

export const gitHubActionRefusalOf = (errors: ReadonlyArray<GitHubGraphqlError>): GitHubActionRefusal | null => {
  const forbidden = errors.find(error => error.type === 'FORBIDDEN')
  if (forbidden !== undefined) {
    return { _tag: 'Forbidden', message: forbidden.message }
  }
  const notFound = errors.find(error => error.type === 'NOT_FOUND')
  if (notFound !== undefined) {
    return { _tag: 'NotFound', message: notFound.message }
  }
  return errors.length === 0 ? null : { _tag: 'Refused', message: errors.map(error => error.message).join(' ') }
}

export const resultOfGitHubRefusal = (refusal: Exclude<GitHubActionRefusal, { readonly _tag: 'NotFound' }>): PullRequestActionResult =>
  refusal._tag === 'Forbidden' ? { _tag: 'NotPermitted', message: refusal.message } : { _tag: 'Blocked', message: refusal.message }
