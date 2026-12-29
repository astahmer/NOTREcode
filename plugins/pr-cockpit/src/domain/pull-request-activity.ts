import { Schema } from 'effect'
import { PullRequestAuthor } from './pull-request.ts'

export const ReactionContent = Schema.Literals(['thumbs-up', 'thumbs-down', 'laugh', 'hooray', 'confused', 'heart', 'rocket', 'eyes'])
export type ReactionContent = typeof ReactionContent.Type

export const Reaction = Schema.Struct({
  content: ReactionContent,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  viewerHasReacted: Schema.Boolean,
})
export type Reaction = typeof Reaction.Type

const Remark = Schema.Struct({
  id: Schema.NonEmptyString,
  author: Schema.NullOr(PullRequestAuthor),
  body: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  editedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  url: Schema.String,
  isHidden: Schema.Boolean,
  reactions: Schema.Array(Reaction),
})

export const PullRequestComment = Schema.Struct({
  ...Remark.fields,
  viewerCanEdit: Schema.Boolean,
})
export type PullRequestComment = typeof PullRequestComment.Type

export const SubmittedReviewState = Schema.Literals(['approved', 'changes-requested', 'commented', 'dismissed'])
export type SubmittedReviewState = typeof SubmittedReviewState.Type

export const SubmittedReview = Schema.Struct({
  ...Remark.fields,
  state: SubmittedReviewState,
  commitSha: Schema.NullOr(Schema.String),
  viewerDidAuthor: Schema.optionalKey(Schema.Boolean),
})
export type SubmittedReview = typeof SubmittedReview.Type

export const DiffSide = Schema.Literals(['old', 'new'])
export type DiffSide = typeof DiffSide.Type

export const ReviewThread = Schema.Struct({
  id: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  side: DiffSide,
  line: Schema.NullOr(Schema.Int),
  startLine: Schema.NullOr(Schema.Int),
  startSide: Schema.optionalKey(Schema.NullOr(DiffSide)),
  diffHunk: Schema.String,
  isResolved: Schema.Boolean,
  isOutdated: Schema.Boolean,
  viewerCanReply: Schema.Boolean,
  viewerCanToggleResolved: Schema.Boolean,
  comments: Schema.Array(PullRequestComment),
  nextCommentsCursor: Schema.NullOr(Schema.String),
})
export type ReviewThread = typeof ReviewThread.Type

export const ReviewThreadCommentsPage = Schema.Struct({
  comments: Schema.Array(PullRequestComment),
  nextCommentsCursor: Schema.NullOr(Schema.String),
})
export type ReviewThreadCommentsPage = typeof ReviewThreadCommentsPage.Type

export const ReviewVerdict = Schema.Literals(['comment', 'approve', 'request-changes'])
export type ReviewVerdict = typeof ReviewVerdict.Type

export const ReviewPermissions = Schema.Struct({
  comment: Schema.Boolean,
  verdicts: Schema.Array(ReviewVerdict),
  requestReviewers: Schema.Boolean,
  approvalCounts: Schema.Boolean,
})
export type ReviewPermissions = typeof ReviewPermissions.Type

export const PULL_REQUEST_ACTIVITY_DEPTH_MIN = 1
export const PULL_REQUEST_ACTIVITY_DEPTH_MAX = 20
export const PullRequestActivityDepth = Schema.Int.check(
  Schema.isBetween({ minimum: PULL_REQUEST_ACTIVITY_DEPTH_MIN, maximum: PULL_REQUEST_ACTIVITY_DEPTH_MAX }),
)
export type PullRequestActivityDepth = typeof PullRequestActivityDepth.Type

export const PullRequestActivity = Schema.Struct({
  headSha: Schema.String,
  comments: Schema.Array(PullRequestComment),
  reviews: Schema.Array(SubmittedReview),
  threads: Schema.Array(ReviewThread),
  reactions: Schema.Array(Reaction),
  permissions: ReviewPermissions,
  truncated: Schema.Boolean,
  commentsTruncated: Schema.Boolean,
  threadsTruncated: Schema.Boolean,
  reviewsTruncated: Schema.Boolean,
  commentsTotalCount: Schema.Int,
  reviewsTotalCount: Schema.Int,
  threadsTotalCount: Schema.Int,
})
export type PullRequestActivity = typeof PullRequestActivity.Type

export type ConversationEntry =
  | { readonly _tag: 'Comment'; readonly at: number; readonly comment: PullRequestComment }
  | { readonly _tag: 'Review'; readonly at: number; readonly review: SubmittedReview }
  | { readonly _tag: 'Thread'; readonly at: number; readonly thread: ReviewThread }

export const conversationEntriesOf = (activity: PullRequestActivity): ReadonlyArray<ConversationEntry> => {
  const entries: ReadonlyArray<ConversationEntry> = [
    ...activity.comments.map((comment): ConversationEntry => ({ _tag: 'Comment', at: comment.createdAt.epochMilliseconds, comment })),
    ...activity.reviews.flatMap((review): ReadonlyArray<ConversationEntry> =>
      review.state === 'commented' && review.body.trim() === '' ? [] : [{ _tag: 'Review', at: review.createdAt.epochMilliseconds, review }],
    ),
    ...activity.threads.map((thread): ConversationEntry => ({ _tag: 'Thread', at: thread.comments[0]?.createdAt.epochMilliseconds ?? 0, thread })),
  ]
  return entries.toSorted((left, right) => left.at - right.at)
}
