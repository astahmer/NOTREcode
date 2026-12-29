import { Schema } from 'effect'
import type {
  PullRequestActivity,
  PullRequestComment,
  Reaction,
  ReactionContent,
  ReviewPermissions,
  ReviewThread,
  ReviewThreadCommentsPage,
  ReviewVerdict,
  SubmittedReview,
  SubmittedReviewState,
} from '../../domain/pull-request-activity.ts'
import type { ReviewerCandidate, ReviewerCandidates } from '../../domain/pull-request-review.ts'

export const GITHUB_ACTIVITY_PAGE_LIMIT = 5

const REMARK_FIELDS =
  'id body createdAt lastEditedAt url isMinimized author { __typename login avatarUrl } reactionGroups { content viewerHasReacted reactors { totalCount } }'
const COMMENT_FIELDS = `${REMARK_FIELDS} viewerDidAuthor viewerCanUpdate`
const THREAD_COMMENT_FIELDS = `pageInfo { hasNextPage endCursor } nodes { ${COMMENT_FIELDS} state }`

export const GITHUB_REVIEW_STANDING_FIELDS = 'id headRefOid locked viewerDidAuthor'

export const GITHUB_PULL_REQUEST_ACTIVITY_QUERY = `query PrCockpitPullRequestActivity($owner: String!, $name: String!, $number: Int!, $withComments: Boolean!, $commentsAfter: String, $withReviews: Boolean!, $reviewsAfter: String, $withThreads: Boolean!, $threadsAfter: String) {
  repository(owner: $owner, name: $name) {
    viewerPermission
    isArchived
    pullRequest(number: $number) {
      ${GITHUB_REVIEW_STANDING_FIELDS}
      reactionGroups { content viewerHasReacted reactors { totalCount } }
      comments(first: 100, after: $commentsAfter) @include(if: $withComments) { totalCount pageInfo { hasNextPage endCursor } nodes { ${COMMENT_FIELDS} } }
      reviews(first: 100, after: $reviewsAfter) @include(if: $withReviews) { totalCount pageInfo { hasNextPage endCursor } nodes { ${REMARK_FIELDS} state submittedAt commit { oid } viewerDidAuthor } }
      reviewThreads(first: 50, after: $threadsAfter) @include(if: $withThreads) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id path diffSide line startLine startDiffSide isResolved isOutdated viewerCanReply viewerCanResolve viewerCanUnresolve
          firstComment: comments(first: 1) { nodes { diffHunk } }
          comments(first: 20) { ${THREAD_COMMENT_FIELDS} }
        }
      }
    }
  }
}`

export const GITHUB_REVIEW_THREAD_COMMENTS_QUERY = `query PrCockpitReviewThreadComments($owner: String!, $name: String!, $number: Int!, $threadId: ID!, $after: String!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
  node(id: $threadId) { ... on PullRequestReviewThread { threadPullRequest: pullRequest { id } comments(first: 100, after: $after) { ${THREAD_COMMENT_FIELDS} } } }
}`

/**
 * `assignableUsers` is what GitHub's own reviewer picker offers. Teams are listed only once asked: naming an
 * organization's teams needs `read:org`, and a query GitHub refuses fails whole, people included.
 */
export const GITHUB_REVIEWER_CANDIDATES_QUERY = `query PrCockpitReviewerCandidates($owner: String!, $name: String!, $number: Int!, $search: String!) {
  repository(owner: $owner, name: $name) {
    assignableUsers(first: 50, query: $search) { pageInfo { hasNextPage } nodes { login name avatarUrl } }
    pullRequest(number: $number) {
      author { login }
      reviewRequests(first: 100) { nodes { requestedReviewer { ... on User { login name avatarUrl } ... on Team { slug teamName: name teamAvatarUrl: avatarUrl } } } }
    }
  }
}`

const GitHubPageInfo = Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) })
type GitHubPageInfo = typeof GitHubPageInfo.Type

const connectionOf = <Node extends Schema.Top>(node: Node) => Schema.Struct({ pageInfo: GitHubPageInfo, nodes: Schema.Array(Schema.NullOr(node)) })

const countedConnectionOf = <Node extends Schema.Top>(node: Node) =>
  Schema.Struct({ totalCount: Schema.optionalKey(Schema.Int), pageInfo: GitHubPageInfo, nodes: Schema.Array(Schema.NullOr(node)) })

const reactionContents = {
  THUMBS_UP: 'thumbs-up',
  THUMBS_DOWN: 'thumbs-down',
  LAUGH: 'laugh',
  HOORAY: 'hooray',
  CONFUSED: 'confused',
  HEART: 'heart',
  ROCKET: 'rocket',
  EYES: 'eyes',
} as const satisfies Record<string, ReactionContent>

export const gitHubReactionContents = {
  'thumbs-up': 'THUMBS_UP',
  'thumbs-down': 'THUMBS_DOWN',
  laugh: 'LAUGH',
  hooray: 'HOORAY',
  confused: 'CONFUSED',
  heart: 'HEART',
  rocket: 'ROCKET',
  eyes: 'EYES',
} as const satisfies Readonly<Record<ReactionContent, keyof typeof reactionContents>>

const GitHubReactionGroups = Schema.NullOr(
  Schema.Array(
    Schema.Struct({
      content: Schema.Literals(['THUMBS_UP', 'THUMBS_DOWN', 'LAUGH', 'HOORAY', 'CONFUSED', 'HEART', 'ROCKET', 'EYES']),
      viewerHasReacted: Schema.Boolean,
      reactors: Schema.Struct({ totalCount: Schema.Int }),
    }),
  ),
)

const GitHubRemark = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  lastEditedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  url: Schema.String,
  isMinimized: Schema.Boolean,
  author: Schema.NullOr(Schema.Struct({ __typename: Schema.optionalKey(Schema.String), login: Schema.String, avatarUrl: Schema.String })),
  reactionGroups: GitHubReactionGroups,
})

const GitHubComment = Schema.Struct({ ...GitHubRemark.fields, viewerDidAuthor: Schema.Boolean, viewerCanUpdate: Schema.Boolean })

const GitHubReview = Schema.Struct({
  ...GitHubRemark.fields,
  state: Schema.Literals(['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']),
  submittedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  commit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
  viewerDidAuthor: Schema.Boolean,
})

const GitHubThreadComments = connectionOf(Schema.Struct({ ...GitHubComment.fields, state: Schema.Literals(['PENDING', 'SUBMITTED']) }))

const GitHubReviewThread = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  diffSide: Schema.Literals(['LEFT', 'RIGHT']),
  line: Schema.NullOr(Schema.Int),
  startLine: Schema.NullOr(Schema.Int),
  startDiffSide: Schema.optionalKey(Schema.NullOr(Schema.Literals(['LEFT', 'RIGHT']))),
  isResolved: Schema.Boolean,
  isOutdated: Schema.Boolean,
  viewerCanReply: Schema.Boolean,
  viewerCanResolve: Schema.Boolean,
  viewerCanUnresolve: Schema.Boolean,
  firstComment: Schema.Struct({ nodes: Schema.Array(Schema.NullOr(Schema.Struct({ diffHunk: Schema.String }))) }),
  comments: GitHubThreadComments,
})

const GitHubReviewStandingPullRequest = Schema.Struct({
  id: Schema.String,
  headRefOid: Schema.String,
  locked: Schema.Boolean,
  viewerDidAuthor: Schema.Boolean,
})

const GitHubReviewStandingRepository = Schema.Struct({
  viewerPermission: Schema.NullOr(Schema.Literals(['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE', 'READ'])),
  isArchived: Schema.Boolean,
})

const GitHubActivityPullRequest = Schema.Struct({
  ...GitHubReviewStandingPullRequest.fields,
  reactionGroups: GitHubReactionGroups,
  comments: Schema.optionalKey(countedConnectionOf(GitHubComment)),
  reviews: Schema.optionalKey(Schema.NullOr(countedConnectionOf(GitHubReview))),
  reviewThreads: Schema.optionalKey(countedConnectionOf(GitHubReviewThread)),
})

export const GitHubPullRequestActivityData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ ...GitHubReviewStandingRepository.fields, pullRequest: Schema.NullOr(GitHubActivityPullRequest) })),
})

export const GitHubReviewThreadCommentsData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })) })),
  node: Schema.NullOr(
    Schema.Struct({
      threadPullRequest: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
      comments: Schema.optionalKey(GitHubThreadComments),
    }),
  ),
})

const GitHubSubjectPullRequest = Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String })))

export const GitHubReviewTargetData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ ...GitHubReviewStandingRepository.fields, pullRequest: Schema.NullOr(GitHubReviewStandingPullRequest) })),
  node: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        ofComment: GitHubSubjectPullRequest,
        ofThreadComment: GitHubSubjectPullRequest,
        ofReview: GitHubSubjectPullRequest,
        ofThread: GitHubSubjectPullRequest,
      }),
    ),
  ),
})

export const GitHubReviewerCandidatesData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      assignableUsers: Schema.Struct({
        pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
        nodes: Schema.Array(Schema.NullOr(Schema.Struct({ login: Schema.String, name: Schema.NullOr(Schema.String), avatarUrl: Schema.String }))),
      }),
      pullRequest: Schema.NullOr(
        Schema.Struct({
          author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
          reviewRequests: Schema.NullOr(
            Schema.Struct({
              nodes: Schema.Array(
                Schema.NullOr(
                  Schema.Struct({
                    requestedReviewer: Schema.NullOr(
                      Schema.Struct({
                        login: Schema.optionalKey(Schema.String),
                        name: Schema.optionalKey(Schema.NullOr(Schema.String)),
                        avatarUrl: Schema.optionalKey(Schema.String),
                        slug: Schema.optionalKey(Schema.String),
                        teamName: Schema.optionalKey(Schema.String),
                        teamAvatarUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
                      }),
                    ),
                  }),
                ),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
})

const WRITERS: ReadonlySet<string | null> = new Set(['ADMIN', 'MAINTAIN', 'WRITE'])

/** GitHub refuses an author's verdict on their own pull request, anyone but a writer on a locked conversation, and everyone in an archived repository. */
// oxlint-disable-next-line antislop/no-export-bag -- the GitHub activity read seam: the GitHub strategy and review mutations plus the activity, reactor and review tests share queries, schemas, permissions, reaction contents and page mappers
export const gitHubReviewPermissionsOf = (
  repository: typeof GitHubReviewStandingRepository.Type,
  pullRequest: typeof GitHubReviewStandingPullRequest.Type,
): ReviewPermissions => {
  const isWriter = WRITERS.has(repository.viewerPermission)
  const comment = !repository.isArchived && (!pullRequest.locked || isWriter)
  const verdicts: ReadonlyArray<ReviewVerdict> = pullRequest.viewerDidAuthor ? ['comment'] : ['comment', 'approve', 'request-changes']
  return {
    comment,
    verdicts: comment ? verdicts : [],
    requestReviewers: !repository.isArchived && (isWriter || repository.viewerPermission === 'TRIAGE'),
    approvalCounts: isWriter,
  }
}

const reactionsOf = (groups: typeof GitHubReactionGroups.Type): ReadonlyArray<Reaction> =>
  (groups ?? []).flatMap(group =>
    group.reactors.totalCount === 0
      ? []
      : [{ content: reactionContents[group.content], count: group.reactors.totalCount, viewerHasReacted: group.viewerHasReacted }],
  )

const authorOf = (author: (typeof GitHubRemark.Type)['author']) =>
  author === null ? null : { login: author.login, avatarUrl: author.avatarUrl, ...(author.__typename === 'Bot' ? { isApp: true } : null) }

const remarkOf = (remark: typeof GitHubRemark.Type) => ({
  id: remark.id,
  author: authorOf(remark.author),
  body: remark.body,
  createdAt: remark.createdAt,
  editedAt: remark.lastEditedAt,
  url: remark.url,
  isHidden: remark.isMinimized,
  reactions: reactionsOf(remark.reactionGroups),
})

const commentOf = (comment: typeof GitHubComment.Type): PullRequestComment => ({
  ...remarkOf(comment),
  viewerCanEdit: comment.viewerDidAuthor && comment.viewerCanUpdate,
})

const nextCursorOf = (pageInfo: GitHubPageInfo): string | null => (pageInfo.hasNextPage ? pageInfo.endCursor : null)

const presentNodes = <Node>(nodes: ReadonlyArray<Node | null>): ReadonlyArray<Node> => nodes.flatMap(node => (node === null ? [] : [node]))

/** A comment of a review still being written on github.com is `PENDING`: only its author sees it, so it is no part of the conversation yet. */
const threadCommentsPageOf = (comments: typeof GitHubThreadComments.Type): ReviewThreadCommentsPage => ({
  comments: presentNodes(comments.nodes).flatMap(comment => (comment.state === 'PENDING' ? [] : [commentOf(comment)])),
  nextCommentsCursor: nextCursorOf(comments.pageInfo),
})

const reviewStates = {
  COMMENTED: 'commented',
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes-requested',
  DISMISSED: 'dismissed',
} as const satisfies Record<string, SubmittedReviewState>

const submittedReviewsOf = (review: typeof GitHubReview.Type): ReadonlyArray<SubmittedReview> =>
  review.state === 'PENDING'
    ? []
    : [
        {
          ...remarkOf(review),
          createdAt: review.submittedAt ?? review.createdAt,
          state: reviewStates[review.state],
          commitSha: review.commit?.oid ?? null,
          viewerDidAuthor: review.viewerDidAuthor,
        },
      ]

const reviewThreadsOf = (thread: typeof GitHubReviewThread.Type): ReadonlyArray<ReviewThread> => {
  const page = threadCommentsPageOf(thread.comments)
  return page.comments.length === 0
    ? []
    : [
        {
          id: thread.id,
          path: thread.path,
          side: thread.diffSide === 'LEFT' ? 'old' : 'new',
          line: thread.line,
          startLine: thread.startLine,
          ...(thread.startDiffSide === undefined || thread.startDiffSide === null ? null : { startSide: thread.startDiffSide === 'LEFT' ? 'old' : 'new' }),
          diffHunk: thread.firstComment.nodes[0]?.diffHunk ?? '',
          isResolved: thread.isResolved,
          isOutdated: thread.isOutdated,
          viewerCanReply: thread.viewerCanReply,
          viewerCanToggleResolved: thread.isResolved ? thread.viewerCanUnresolve : thread.viewerCanResolve,
          ...page,
        },
      ]
}

export type GitHubActivityPart = Omit<
  PullRequestActivity,
  'truncated' | 'commentsTruncated' | 'threadsTruncated' | 'reviewsTruncated' | 'commentsTotalCount' | 'reviewsTotalCount' | 'threadsTotalCount'
>

export interface GitHubActivityPage {
  readonly activity: GitHubActivityPart
  readonly commentsAfter: string | null
  readonly reviewsAfter: string | null
  readonly threadsAfter: string | null
  readonly commentsTotalCount: number | null
  readonly reviewsTotalCount: number | null
  readonly threadsTotalCount: number | null
}

export const toPullRequestActivityPage = (
  repository: typeof GitHubReviewStandingRepository.Type,
  pullRequest: typeof GitHubActivityPullRequest.Type,
): GitHubActivityPage => {
  const { comments, reviews, reviewThreads } = pullRequest
  const commentNodes = presentNodes(comments?.nodes ?? []).map(commentOf)
  const reviewNodes = presentNodes(reviews?.nodes ?? []).flatMap(submittedReviewsOf)
  const threadNodes = presentNodes(reviewThreads?.nodes ?? []).flatMap(reviewThreadsOf)
  return {
    activity: {
      headSha: pullRequest.headRefOid,
      comments: commentNodes,
      reviews: reviewNodes,
      threads: threadNodes,
      reactions: reactionsOf(pullRequest.reactionGroups),
      permissions: gitHubReviewPermissionsOf(repository, pullRequest),
    },
    commentsAfter: comments === undefined ? null : nextCursorOf(comments.pageInfo),
    reviewsAfter: reviews === undefined || reviews === null ? null : nextCursorOf(reviews.pageInfo),
    threadsAfter: reviewThreads === undefined ? null : nextCursorOf(reviewThreads.pageInfo),
    commentsTotalCount: comments === undefined || comments === null ? null : Math.max(comments.totalCount ?? 0, commentNodes.length),
    reviewsTotalCount: reviews === undefined || reviews === null ? null : Math.max(reviews.totalCount ?? 0, reviewNodes.length),
    threadsTotalCount: reviewThreads === undefined || reviewThreads === null ? null : Math.max(reviewThreads.totalCount ?? 0, threadNodes.length),
  }
}

export const toReviewThreadCommentsPage = (data: typeof GitHubReviewThreadCommentsData.Type): ReviewThreadCommentsPage | null => {
  const pullRequestId = data.repository?.pullRequest?.id
  const { node } = data
  return node?.comments === undefined || pullRequestId === undefined || node.threadPullRequest?.id !== pullRequestId
    ? null
    : threadCommentsPageOf(node.comments)
}

export const toReviewerCandidates = (
  assignable: NonNullable<(typeof GitHubReviewerCandidatesData.Type)['repository']>['assignableUsers'],
  pullRequest: NonNullable<NonNullable<(typeof GitHubReviewerCandidatesData.Type)['repository']>['pullRequest']>,
  search: string,
): ReviewerCandidates => {
  const wanted = search.trim().toLowerCase()
  const requested = presentNodes(pullRequest.reviewRequests?.nodes ?? []).flatMap(({ requestedReviewer }): ReadonlyArray<ReviewerCandidate> => {
    if (requestedReviewer?.login !== undefined) {
      const { login, name = null, avatarUrl = null } = requestedReviewer
      return [{ login, kind: 'person', name, avatarUrl, isRequested: true }]
    }
    return requestedReviewer?.slug === undefined
      ? []
      : [
          {
            login: requestedReviewer.slug,
            kind: 'team',
            name: requestedReviewer.teamName ?? null,
            avatarUrl: requestedReviewer.teamAvatarUrl ?? null,
            isRequested: true,
          },
        ]
  })
  const requestedPeople = new Set(requested.flatMap(reviewer => (reviewer.kind === 'person' ? [reviewer.login] : [])))
  const matches = (candidate: ReviewerCandidate) => `${candidate.login} ${candidate.name ?? ''}`.toLowerCase().includes(wanted)
  const others = presentNodes(assignable.nodes).flatMap((user): ReadonlyArray<ReviewerCandidate> =>
    requestedPeople.has(user.login) || user.login === pullRequest.author?.login ? [] : [{ ...user, kind: 'person', isRequested: false }],
  )
  return { candidates: [...requested.filter(matches), ...others], truncated: assignable.pageInfo.hasNextPage }
}
