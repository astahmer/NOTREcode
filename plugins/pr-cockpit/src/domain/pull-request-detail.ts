import { Effect, Schema } from 'effect'
import { ForgeAction, MergeMethod } from './forge-capabilities.ts'
import { PullRequestListEntry } from './pull-request.ts'

export const ReviewerState = Schema.Literals(['approved', 'changes-requested', 'commented', 'pending-request'])
export type ReviewerState = typeof ReviewerState.Type

export const ReviewerKind = Schema.Literals(['person', 'team'])
export type ReviewerKind = typeof ReviewerKind.Type

export const PullRequestReviewer = Schema.Struct({
  login: Schema.String,
  kind: ReviewerKind,
  state: ReviewerState,
  commitSha: Schema.NullOr(Schema.String),
})
export type PullRequestReviewer = typeof PullRequestReviewer.Type

export const MergeStatus = Schema.Literals(['clean', 'blocked', 'behind', 'unstable', 'conflicting', 'draft', 'unknown'])
export type MergeStatus = typeof MergeStatus.Type

export const PullRequestMergeFacts = Schema.Struct({
  status: MergeStatus,
  allowedMergeMethods: Schema.Array(MergeMethod),
  defaultMergeMethod: Schema.NullOr(MergeMethod),
  viewerPermissions: Schema.Array(ForgeAction),
  autoMergeAllowed: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
})
export type PullRequestMergeFacts = typeof PullRequestMergeFacts.Type

export const PullRequestAutoMerge = Schema.Struct({ method: MergeMethod })
export type PullRequestAutoMerge = typeof PullRequestAutoMerge.Type

export const PullRequestDetail = Schema.Struct({
  ...PullRequestListEntry.fields,
  body: Schema.String,
  viewerMayEdit: Schema.Boolean,
  reviewers: Schema.Array(PullRequestReviewer),
  commentCount: Schema.Int,
  commitCount: Schema.Int,
  headSha: Schema.String,
  mergedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  closedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  merge: PullRequestMergeFacts,
  viewerMayLabel: Schema.Boolean,
  autoMerge: Schema.NullOr(PullRequestAutoMerge),
  headRepository: Schema.NullOr(Schema.String),
  headBranchExists: Schema.Boolean,
})
export type PullRequestDetail = typeof PullRequestDetail.Type
