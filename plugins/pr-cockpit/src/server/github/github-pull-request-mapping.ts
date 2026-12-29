import { Schema } from 'effect'
import { rollupChecksState } from '../../domain/checks-rollup.ts'
import type { CheckOutcome } from '../../domain/checks-rollup.ts'
import type { ForgeHost } from '../../domain/forge-repository.ts'
import { PullRequestNumber } from '../../domain/pull-request.ts'
import type { Mergeability, PullRequestAuthor, PullRequestListEntry, PullRequestState, ReviewDecision, ViewerInvolvement } from '../../domain/pull-request.ts'

export const GITHUB_PULL_REQUEST_SEARCH_QUERY = `query PrCockpitPullRequestSearch($searchQuery: String!, $first: Int!, $after: String) {
  search(type: ISSUE, query: $searchQuery, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number title url state isDraft createdAt updatedAt
        additions deletions changedFiles
        headRefName baseRefName isCrossRepository mergeable reviewDecision
        headRepositoryOwner { login }
        author { __typename login avatarUrl }
        repository { name owner { login } }
        labels(first: 100) { nodes { name color } }
        reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`

const GitHubCheckRollupState = Schema.Literals(['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED'])

const nodesOf = <S extends Schema.Top>(item: S) => Schema.NullOr(Schema.Struct({ nodes: Schema.NullOr(Schema.Array(Schema.NullOr(item))) }))

export const GitHubCommitRollupNode = Schema.Struct({
  commit: Schema.Struct({ statusCheckRollup: Schema.NullOr(Schema.Struct({ state: GitHubCheckRollupState })) }),
})

export const GitHubSearchPullRequest = Schema.Struct({
  number: PullRequestNumber,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  additions: Schema.NullOr(Schema.Int),
  deletions: Schema.NullOr(Schema.Int),
  changedFiles: Schema.NullOr(Schema.Int),
  headRefName: Schema.String,
  baseRefName: Schema.String,
  isCrossRepository: Schema.Boolean,
  headRepositoryOwner: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  mergeable: Schema.Literals(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  reviewDecision: Schema.NullOr(Schema.Literals(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'])),
  author: Schema.NullOr(Schema.Struct({ __typename: Schema.optionalKey(Schema.String), login: Schema.String, avatarUrl: Schema.String })),
  repository: Schema.Struct({ name: Schema.String, owner: Schema.Struct({ login: Schema.String }) }),
  labels: nodesOf(Schema.Struct({ name: Schema.String, color: Schema.String })),
  reviewRequests: nodesOf(Schema.Struct({ requestedReviewer: Schema.NullOr(Schema.Struct({ login: Schema.optionalKey(Schema.String) })) })),
  commits: nodesOf(GitHubCommitRollupNode),
})
export type GitHubSearchPullRequest = typeof GitHubSearchPullRequest.Type

export const GitHubPullRequestSearchData = Schema.Struct({
  search: Schema.Struct({
    issueCount: Schema.Int,
    pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
    nodes: Schema.Array(Schema.NullOr(GitHubSearchPullRequest)),
  }),
})

const pullRequestStates = { OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' } as const satisfies Record<GitHubSearchPullRequest['state'], PullRequestState>

const mergeabilities = { MERGEABLE: 'mergeable', CONFLICTING: 'conflicting', UNKNOWN: 'unknown' } as const satisfies Record<
  GitHubSearchPullRequest['mergeable'],
  Mergeability
>

const reviewDecisions = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes-requested', REVIEW_REQUIRED: 'review-required' } as const satisfies Record<
  NonNullable<GitHubSearchPullRequest['reviewDecision']>,
  ReviewDecision
>

/** GitHub rolls a commit's checks and statuses up itself; `ERROR` is a failed status, `EXPECTED` a status not yet reported. */
const checkOutcomes = { SUCCESS: 'success', FAILURE: 'failure', ERROR: 'failure', PENDING: 'pending', EXPECTED: 'pending' } as const satisfies Record<
  typeof GitHubCheckRollupState.Type,
  CheckOutcome
>

export interface GitHubEntryContext {
  readonly host: ForgeHost
  readonly viewerLogin: string
  /** The search had `review-requested:<viewer>`: GitHub matched a review request to the viewer or one of their teams. */
  readonly searchedReviewRequests: boolean
}

const involvementOf = (pullRequest: GitHubSearchPullRequest, context: GitHubEntryContext): ViewerInvolvement => {
  const viewer = context.viewerLogin.toLowerCase()
  if (pullRequest.author?.login.toLowerCase() === viewer) {
    return 'authored'
  }
  const requested = (pullRequest.reviewRequests?.nodes ?? []).some(request => request?.requestedReviewer?.login?.toLowerCase() === viewer)
  return requested || context.searchedReviewRequests ? 'review-requested' : 'other'
}

const toAuthor = (author: GitHubSearchPullRequest['author']): PullRequestAuthor | null =>
  author === null ? null : { login: author.login, avatarUrl: author.avatarUrl, ...(author.__typename === 'Bot' ? { isApp: true } : null) }

export const toPullRequestListEntry = (pullRequest: GitHubSearchPullRequest, context: GitHubEntryContext): PullRequestListEntry => {
  const rollup = pullRequest.commits?.nodes?.at(-1)?.commit.statusCheckRollup ?? null
  const { additions, deletions, changedFiles } = pullRequest
  return {
    repository: { host: context.host, owner: pullRequest.repository.owner.login, name: pullRequest.repository.name },
    number: pullRequest.number,
    title: pullRequest.title,
    url: pullRequest.url,
    state: pullRequestStates[pullRequest.state],
    isDraft: pullRequest.isDraft,
    author: toAuthor(pullRequest.author),
    headBranch: pullRequest.headRefName,
    baseBranch: pullRequest.baseRefName,
    isCrossRepository: pullRequest.isCrossRepository,
    headRepositoryOwner: pullRequest.headRepositoryOwner?.login ?? null,
    labels: (pullRequest.labels?.nodes ?? []).flatMap(label => (label === null ? [] : [label])),
    checksState: rollupChecksState(rollup === null ? [] : [checkOutcomes[rollup.state]]),
    reviewDecision: pullRequest.reviewDecision === null ? 'none' : reviewDecisions[pullRequest.reviewDecision],
    mergeability: mergeabilities[pullRequest.mergeable],
    changeSize: additions === null || deletions === null || changedFiles === null ? null : { additions, deletions, changedFiles },
    createdAt: pullRequest.createdAt,
    updatedAt: pullRequest.updatedAt,
    involvement: involvementOf(pullRequest, context),
  }
}
