import { Schema } from 'effect'
import type { DateTime } from 'effect'
import { PullRequestMergeFacts } from './pull-request-detail.ts'
import type { PullRequestDetail } from './pull-request-detail.ts'
import { PullRequestTarget } from './pull-request-target.ts'
import { ChecksState, Mergeability, PullRequestAuthor, PullRequestChangeSize, PullRequestState, ReviewDecision } from './pull-request.ts'

export const ThreadId = Schema.NonEmptyString.pipe(Schema.brand('ThreadId'))
export type ThreadId = typeof ThreadId.Type

export const PullRequestLinkSource = Schema.Literals(['manual', 'branch'])
export type PullRequestLinkSource = typeof PullRequestLinkSource.Type

export const PullRequestSnapshot = Schema.Struct({
  title: Schema.String,
  state: PullRequestState,
  isDraft: Schema.Boolean,
  author: Schema.NullOr(PullRequestAuthor),
  headBranch: Schema.String,
  baseBranch: Schema.String,
  checksState: ChecksState,
  reviewDecision: ReviewDecision,
  mergeability: Mergeability,
  headSha: Schema.String,
  changeSize: Schema.NullOr(PullRequestChangeSize),
  merge: PullRequestMergeFacts,
  updatedAt: Schema.DateTimeUtcFromString,
  closedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  syncedAt: Schema.DateTimeUtcFromString,
})
export type PullRequestSnapshot = typeof PullRequestSnapshot.Type

export const ThreadPullRequestLink = Schema.Struct({
  threadId: ThreadId,
  pullRequest: PullRequestTarget,
  url: Schema.String,
  source: PullRequestLinkSource,
  linkedAt: Schema.DateTimeUtcFromString,
  snapshot: Schema.NullOr(PullRequestSnapshot),
})
export type ThreadPullRequestLink = typeof ThreadPullRequestLink.Type

export const LinkedThread = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  linkedAt: Schema.DateTimeUtcFromString,
})
export type LinkedThread = typeof LinkedThread.Type

export const snapshotOfPullRequestDetail = (detail: PullRequestDetail, syncedAt: DateTime.Utc): PullRequestSnapshot => ({
  title: detail.title,
  state: detail.state,
  isDraft: detail.isDraft,
  author: detail.author,
  headBranch: detail.headBranch,
  baseBranch: detail.baseBranch,
  checksState: detail.checksState,
  reviewDecision: detail.reviewDecision,
  mergeability: detail.mergeability,
  headSha: detail.headSha,
  changeSize: detail.changeSize,
  merge: detail.merge,
  updatedAt: detail.updatedAt,
  closedAt: detail.closedAt ?? detail.mergedAt,
  syncedAt,
})
