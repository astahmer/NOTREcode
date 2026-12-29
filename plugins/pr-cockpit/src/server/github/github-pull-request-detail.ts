import { Schema } from 'effect'
import type { ForgeAction, MergeMethod } from '../../domain/forge-capabilities.ts'
import type { MergeStatus, PullRequestDetail, PullRequestReviewer, ReviewerState } from '../../domain/pull-request-detail.ts'
import { GitHubCommitRollupNode, GitHubSearchPullRequest, toPullRequestListEntry } from './github-pull-request-mapping.ts'
import type { GitHubEntryContext } from './github-pull-request-mapping.ts'

const REVIEWER_REVIEW_FIELDS = 'state author { login } commit { oid }'

/**
 * `latestReviews` is each person's last review, so a comment after an approval hides the approval;
 * `latestOpinionatedReviews` is their last verdict, and leaves out people who only commented or whose verdict was dismissed.
 */
export const GITHUB_PULL_REQUEST_DETAIL_QUERY = `query PrCockpitPullRequestDetail($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod viewerPermission autoMergeAllowed
    pullRequest(number: $number) {
      number title url state isDraft body createdAt updatedAt mergedAt closedAt
      additions deletions changedFiles
      headRefName baseRefName headRefOid isCrossRepository
      headRepositoryOwner { login }
      headRepository { nameWithOwner viewerPermission }
      headRef { name }
      autoMergeRequest { mergeMethod }
      mergeable mergeStateStatus reviewDecision
      viewerCanUpdate viewerCanClose viewerCanReopen
      author { login avatarUrl }
      repository { name owner { login } }
      labels(first: 100) { nodes { name color } }
      latestOpinionatedReviews(first: 50) { nodes { ${REVIEWER_REVIEW_FIELDS} } }
      latestReviews(first: 50) { nodes { ${REVIEWER_REVIEW_FIELDS} } }
      reviewRequests(first: 50) {
        nodes { requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { slug organization { login } } } }
      }
      comments { totalCount }
      commits(last: 1) { totalCount nodes { commit { statusCheckRollup { state } } } }
    }
  }
}`

const GitHubMergeMethod = Schema.Literals(['MERGE', 'SQUASH', 'REBASE'])

const GitHubViewerPermission = Schema.NullOr(Schema.Literals(['ADMIN', 'MAINTAIN', 'MODERATE', 'WRITE', 'TRIAGE', 'TRIAGE_PLUS', 'READ']))

const GitHubRequestedReviewer = Schema.Struct({
  __typename: Schema.String,
  login: Schema.optionalKey(Schema.String),
  slug: Schema.optionalKey(Schema.String),
  organization: Schema.optionalKey(Schema.Struct({ login: Schema.String })),
})

const GitHubReviewerReviews = Schema.NullOr(
  Schema.Struct({
    nodes: Schema.NullOr(
      Schema.Array(
        Schema.NullOr(
          Schema.Struct({
            state: Schema.Literals(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']),
            author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
            commit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
          }),
        ),
      ),
    ),
  }),
)

const GitHubDetailPullRequest = Schema.Struct({
  ...GitHubSearchPullRequest.fields,
  body: Schema.String,
  mergedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  closedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  headRefOid: Schema.String,
  headRepository: Schema.NullOr(Schema.Struct({ nameWithOwner: Schema.String, viewerPermission: GitHubViewerPermission })),
  headRef: Schema.NullOr(Schema.Struct({ name: Schema.String })),
  autoMergeRequest: Schema.NullOr(Schema.Struct({ mergeMethod: GitHubMergeMethod })),
  mergeStateStatus: Schema.Literals(['BEHIND', 'BLOCKED', 'CLEAN', 'DIRTY', 'DRAFT', 'HAS_HOOKS', 'UNKNOWN', 'UNSTABLE']),
  viewerCanUpdate: Schema.Boolean,
  viewerCanClose: Schema.Boolean,
  viewerCanReopen: Schema.Boolean,
  latestOpinionatedReviews: GitHubReviewerReviews,
  latestReviews: GitHubReviewerReviews,
  reviewRequests: Schema.NullOr(
    Schema.Struct({ nodes: Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Struct({ requestedReviewer: Schema.NullOr(GitHubRequestedReviewer) })))) }),
  ),
  comments: Schema.Struct({ totalCount: Schema.Int }),
  commits: Schema.Struct({
    totalCount: Schema.Int,
    nodes: Schema.NullOr(Schema.Array(Schema.NullOr(GitHubCommitRollupNode))),
  }),
})
type GitHubDetailPullRequest = typeof GitHubDetailPullRequest.Type

const GitHubDetailRepository = Schema.Struct({
  mergeCommitAllowed: Schema.Boolean,
  squashMergeAllowed: Schema.Boolean,
  rebaseMergeAllowed: Schema.Boolean,
  viewerDefaultMergeMethod: GitHubMergeMethod,
  viewerPermission: GitHubViewerPermission,
  autoMergeAllowed: Schema.Boolean,
  pullRequest: Schema.NullOr(GitHubDetailPullRequest),
})
type GitHubDetailRepository = typeof GitHubDetailRepository.Type

export const GitHubPullRequestDetailData = Schema.Struct({ repository: Schema.NullOr(GitHubDetailRepository) })

const mergeMethods = { MERGE: 'merge', SQUASH: 'squash', REBASE: 'rebase' } as const satisfies Record<typeof GitHubMergeMethod.Type, MergeMethod>

/** `HAS_HOOKS` is a clean merge with pre-receive hooks to run; `DIRTY` is a conflict. */
const mergeStatuses = {
  CLEAN: 'clean',
  HAS_HOOKS: 'clean',
  BLOCKED: 'blocked',
  BEHIND: 'behind',
  UNSTABLE: 'unstable',
  DIRTY: 'conflicting',
  DRAFT: 'draft',
  UNKNOWN: 'unknown',
} as const satisfies Record<GitHubDetailPullRequest['mergeStateStatus'], MergeStatus>

/** A review that still says something: a dismissed review is withdrawn, a pending one is the viewer's unsent draft. */
const reviewStates = new Map<string, ReviewerState>([
  ['APPROVED', 'approved'],
  ['CHANGES_REQUESTED', 'changes-requested'],
  ['COMMENTED', 'commented'],
])

const reviewersOf = (pullRequest: GitHubDetailPullRequest): ReadonlyArray<PullRequestReviewer> => {
  const requested = (pullRequest.reviewRequests?.nodes ?? []).flatMap((request): ReadonlyArray<PullRequestReviewer> => {
    const reviewer = request?.requestedReviewer ?? null
    if (reviewer?.login !== undefined) {
      return [{ login: reviewer.login, kind: 'person', state: 'pending-request', commitSha: null }]
    }
    return reviewer?.slug !== undefined && reviewer.organization !== undefined
      ? [{ login: `${reviewer.organization.login}/${reviewer.slug}`, kind: 'team', state: 'pending-request', commitSha: null }]
      : []
  })
  const listed = new Set(requested.map(reviewer => reviewer.login.toLowerCase()))
  const author = pullRequest.author?.login.toLowerCase()
  const reviews = [...(pullRequest.latestOpinionatedReviews?.nodes ?? []), ...(pullRequest.latestReviews?.nodes ?? [])]
  const reviewed = reviews.flatMap((review): ReadonlyArray<PullRequestReviewer> => {
    const state = review === null ? undefined : reviewStates.get(review.state)
    const login = review?.author?.login
    if (state === undefined || login === undefined || login.toLowerCase() === author || listed.has(login.toLowerCase())) {
      return []
    }
    listed.add(login.toLowerCase())
    return [{ login, kind: 'person', state, commitSha: review?.commit?.oid ?? null }]
  })
  return [...requested, ...reviewed]
}

const canWritePermission = (permission: string | null): boolean => permission === 'ADMIN' || permission === 'MAINTAIN' || permission === 'WRITE'

/**
 * What the viewer may do, from GitHub's own answers: merge with write access or more (GitHub's repository rules may
 * still block a given merge), mark ready with `viewerCanUpdate` (the author or a writer), close and reopen with the
 * pull request's own flags.
 */
const viewerPermissionsOf = (repository: GitHubDetailRepository, pullRequest: GitHubDetailPullRequest): ReadonlyArray<ForgeAction> => {
  const canWrite = canWritePermission(repository.viewerPermission)
  const canWriteHead = canWritePermission(pullRequest.headRepository?.viewerPermission ?? null)
  return [
    ...(canWrite ? (['merge'] as const) : []),
    ...(pullRequest.viewerCanUpdate ? (['ready'] as const) : []),
    ...(pullRequest.viewerCanClose ? (['close'] as const) : []),
    ...(pullRequest.viewerCanReopen ? (['reopen'] as const) : []),
    ...(canWrite && repository.autoMergeAllowed ? (['enable-auto-merge'] as const) : []),
    ...(canWrite ? (['disable-auto-merge'] as const) : []),
    ...(canWriteHead ? (['delete-branch'] as const) : []),
    ...(canWrite ? (['revert'] as const) : []),
  ]
}

const viewerMayLabelOf = (repository: GitHubDetailRepository): boolean => {
  const permission = repository.viewerPermission
  return permission === 'ADMIN' || permission === 'MAINTAIN' || permission === 'WRITE' || permission === 'TRIAGE'
}

const allowedMergeMethodsOf = (repository: GitHubDetailRepository): ReadonlyArray<MergeMethod> => [
  ...(repository.mergeCommitAllowed ? (['merge'] as const) : []),
  ...(repository.squashMergeAllowed ? (['squash'] as const) : []),
  ...(repository.rebaseMergeAllowed ? (['rebase'] as const) : []),
]

export const toPullRequestDetail = (
  repository: GitHubDetailRepository,
  pullRequest: GitHubDetailPullRequest,
  context: GitHubEntryContext,
): PullRequestDetail => ({
  ...toPullRequestListEntry(pullRequest, context),
  body: pullRequest.body,
  viewerMayEdit: pullRequest.viewerCanUpdate,
  reviewers: reviewersOf(pullRequest),
  commentCount: pullRequest.comments.totalCount,
  commitCount: pullRequest.commits.totalCount,
  headSha: pullRequest.headRefOid,
  mergedAt: pullRequest.mergedAt,
  closedAt: pullRequest.closedAt,
  merge: {
    status: mergeStatuses[pullRequest.mergeStateStatus],
    allowedMergeMethods: allowedMergeMethodsOf(repository),
    defaultMergeMethod: mergeMethods[repository.viewerDefaultMergeMethod],
    viewerPermissions: viewerPermissionsOf(repository, pullRequest),
    autoMergeAllowed: repository.autoMergeAllowed,
  },
  viewerMayLabel: viewerMayLabelOf(repository),
  autoMerge: pullRequest.autoMergeRequest === null ? null : { method: mergeMethods[pullRequest.autoMergeRequest.mergeMethod] },
  headRepository: pullRequest.headRepository?.nameWithOwner ?? null,
  headBranchExists: pullRequest.headRef !== null,
})
