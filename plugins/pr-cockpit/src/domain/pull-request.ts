import { Schema } from 'effect'
import { RepositoryRef } from './forge-repository.ts'

export const PullRequestState = Schema.Literals(['open', 'closed', 'merged'])
export type PullRequestState = typeof PullRequestState.Type

export const ChecksState = Schema.Literals(['passing', 'failing', 'pending', 'none'])
export type ChecksState = typeof ChecksState.Type

export const ReviewDecision = Schema.Literals(['approved', 'changes-requested', 'review-required', 'none'])
export type ReviewDecision = typeof ReviewDecision.Type

export const Mergeability = Schema.Literals(['mergeable', 'conflicting', 'unknown'])
export type Mergeability = typeof Mergeability.Type

export const ViewerInvolvement = Schema.Literals(['authored', 'review-requested', 'other'])
export type ViewerInvolvement = typeof ViewerInvolvement.Type

export const PullRequestNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand('PullRequestNumber'))
export type PullRequestNumber = typeof PullRequestNumber.Type

export const PullRequestAuthor = Schema.Struct({
  login: Schema.String,
  avatarUrl: Schema.String,
  isApp: Schema.optionalKey(Schema.Boolean),
})
export type PullRequestAuthor = typeof PullRequestAuthor.Type

export const PullRequestLabel = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
})
export type PullRequestLabel = typeof PullRequestLabel.Type

export const PullRequestChangeSize = Schema.Struct({
  additions: Schema.Int,
  deletions: Schema.Int,
  changedFiles: Schema.Int,
})
export type PullRequestChangeSize = typeof PullRequestChangeSize.Type

export const PullRequestListEntry = Schema.Struct({
  repository: RepositoryRef,
  number: PullRequestNumber,
  title: Schema.String,
  url: Schema.String,
  state: PullRequestState,
  isDraft: Schema.Boolean,
  author: Schema.NullOr(PullRequestAuthor),
  headBranch: Schema.String,
  baseBranch: Schema.String,
  isCrossRepository: Schema.Boolean,
  headRepositoryOwner: Schema.NullOr(Schema.String),
  labels: Schema.Array(PullRequestLabel),
  checksState: ChecksState,
  reviewDecision: ReviewDecision,
  mergeability: Mergeability,
  changeSize: Schema.NullOr(PullRequestChangeSize),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  involvement: ViewerInvolvement,
})
export type PullRequestListEntry = typeof PullRequestListEntry.Type
