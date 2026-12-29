import { Effect, Option, Schema } from 'effect'
import type { DateTime } from 'effect'
import type { BranchPullRequest } from '../../domain/branch-pull-request.ts'
import type { ForgeCapabilities } from '../../domain/forge-capabilities.ts'
import type { ForgeRateLimit } from '../../domain/forge-rate-limit.ts'
import { ForgeHost, RepositoryRef } from '../../domain/forge-repository.ts'
import { ForgeSignInReason } from '../../domain/forge-sign-in.ts'
import type { PullRequestAction, PullRequestActionResult } from '../../domain/pull-request-action.ts'
import type { PullRequestActivity, ReviewThreadCommentsPage } from '../../domain/pull-request-activity.ts'
import type { PullRequestReactors } from '../../domain/pull-request-reactors.ts'
import type { PullRequestChecks } from '../../domain/pull-request-checks.ts'
import type { PullRequestCommitFiles, PullRequestCommitFilesReadRequest, PullRequestCommits } from '../../domain/pull-request-commits.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import type { PullRequestFiles, PullRequestFilesReadRequest } from '../../domain/pull-request-files.ts'
import type { PullRequestFilterOptionKind, PullRequestFilterOptions } from '../../domain/pull-request-filter-options.ts'
import type { PullRequestFilters } from '../../domain/pull-request-filters.ts'
import type { ChangeLabelsResult, PullRequestLabelCandidates, PullRequestLabelsChange } from '../../domain/pull-request-labels.ts'
import type { PullRequestReviewResult, PullRequestReviewWrite, ReviewerCandidates } from '../../domain/pull-request-review.ts'
import type { CompletionKind, WritingCompletion } from '../../domain/writing-completion.ts'
import type { PullRequestTimeline } from '../../domain/pull-request-timeline.ts'
import type {
  PullRequestFileViewedResult,
  PullRequestFileViewedWrite,
  PullRequestViewedFiles,
  PullRequestViewedFilesReadRequest,
} from '../../domain/pull-request-viewed-files.ts'
import type { PullRequestChangedImage, PullRequestChangedImageRequest, PullRequestImageRef, PullRequestImageResult } from '../../domain/pull-request-image.ts'
import type { PullRequestFileText, PullRequestFileTextRequest } from '../../domain/pull-request-file-text.ts'
import type { PullRequestFileDiff, PullRequestFileDiffRequest } from '../../domain/pull-request-file-diff.ts'
import type { PullRequestTextEdit, PullRequestTextEditResult } from '../../domain/pull-request-text-edit.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestListEntry } from '../../domain/pull-request.ts'

export class ForgeSignInRequired extends Schema.TaggedError<ForgeSignInRequired, { readonly brand: unique symbol }>()('ForgeSignInRequired', {
  host: ForgeHost,
  reason: ForgeSignInReason,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ForgeRequestFailed extends Schema.TaggedError<ForgeRequestFailed, { readonly brand: unique symbol }>()('ForgeRequestFailed', {
  host: ForgeHost,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Check that the forge is reachable and your sign-in is still valid (run `gh auth status`), then refresh.')),
  ),
  unknown: Schema.optionalKey(Schema.Boolean),
}) {}

export class ForgeRepositoryNotFound extends Schema.TaggedError<ForgeRepositoryNotFound, { readonly brand: unique symbol }>()('ForgeRepositoryNotFound', {
  repository: RepositoryRef,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Check that the repository exists and its path and origin remote are right, then refresh.')),
  ),
}) {}

export class ForgePullRequestNotFound extends Schema.TaggedError<ForgePullRequestNotFound, { readonly brand: unique symbol }>()('ForgePullRequestNotFound', {
  pullRequest: PullRequestTarget,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Check that the pull request exists and is visible to your forge account, then refresh.')),
  ),
}) {}

export class ForgeCommitNotFound extends Schema.TaggedError<ForgeCommitNotFound, { readonly brand: unique symbol }>()('ForgeCommitNotFound', {
  pullRequest: PullRequestTarget,
  sha: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check that the commit is still on a branch of the pull request, then refresh.'))),
}) {}

export type ForgeError = ForgeSignInRequired | ForgeRequestFailed

interface ForgeViewer {
  readonly login: string
}

export interface PullRequestSearchRequest {
  readonly repositories: ReadonlyArray<RepositoryRef>
  readonly filters: PullRequestFilters
  readonly limit: number
  readonly after: Option.Option<string>
}

export type PullRequestSearchEnd = { readonly _tag: 'Everything' } | { readonly _tag: 'UpdatedAt'; readonly updatedAt: DateTime.Utc }

export interface PullRequestSearchReadEnd {
  readonly repositories: ReadonlyArray<RepositoryRef>
  readonly end: PullRequestSearchEnd
}

export interface PullRequestSearchPage {
  readonly entries: ReadonlyArray<PullRequestListEntry>
  readonly totalCount: number
  readonly cursor: Option.Option<string>
  readonly rateLimit: Option.Option<ForgeRateLimit>
  readonly readEnds: ReadonlyArray<PullRequestSearchReadEnd>
}

export interface PullRequestFilterOptionsRequest {
  readonly kind: PullRequestFilterOptionKind
  readonly repositories: ReadonlyArray<RepositoryRef>
  readonly search: string
  readonly limit: number
}

export interface PullRequestFilterOptionsAnswer {
  readonly options: PullRequestFilterOptions
  readonly rateLimit: Option.Option<ForgeRateLimit>
}

export type RepositoryLookup =
  | { readonly _tag: 'Visible'; readonly forkParent: Option.Option<RepositoryRef> }
  | { readonly _tag: 'NotVisible'; readonly message: string }

export const forkParentOfLookup = (lookup: RepositoryLookup): Option.Option<RepositoryRef> => (lookup._tag === 'Visible' ? lookup.forkParent : Option.none())

export interface BranchPullRequestRequest {
  readonly repository: RepositoryRef
  readonly headRepository: RepositoryRef
  readonly headBranch: string
}

export interface BranchPullRequestAnswer {
  readonly pullRequest: BranchPullRequest | null
  readonly rateLimit: Option.Option<ForgeRateLimit>
}

export interface PullRequestActivityCursors {
  readonly comments: string | null
  readonly reviews: string | null
  readonly threads: string | null
}

interface PullRequestActivityContinuation {
  readonly depth: number
  readonly activity: PullRequestActivity
  readonly cursors: PullRequestActivityCursors
}

export interface PullRequestActivityRequest {
  readonly depth?: number
  readonly from?: PullRequestActivityContinuation
}

export interface PullRequestActivityRead {
  readonly activity: PullRequestActivity
  readonly cursors: PullRequestActivityCursors
  readonly continued: boolean
}

export interface ForgeStrategy {
  readonly host: ForgeHost
  readonly sshOnlyHosts: ReadonlyArray<ForgeHost>
  readonly forgeName: string
  readonly capabilities: ForgeCapabilities
  readonly viewer: Effect.Effect<ForgeViewer, ForgeError>
  readonly lookUpRepository: (repository: RepositoryRef) => Effect.Effect<RepositoryLookup, ForgeError>
  readonly listPullRequests: (request: PullRequestSearchRequest) => Effect.Effect<PullRequestSearchPage, ForgeError>
  readonly pullRequestFilterOptions: (request: PullRequestFilterOptionsRequest) => Effect.Effect<PullRequestFilterOptionsAnswer, ForgeError>
  readonly pullRequestDetail: (pullRequest: PullRequestTarget) => Effect.Effect<PullRequestDetail, ForgeError | ForgePullRequestNotFound>
  readonly labelCandidates: (pullRequest: PullRequestTarget) => Effect.Effect<PullRequestLabelCandidates, ForgeError | ForgePullRequestNotFound>
  readonly changeLabels: (
    pullRequest: PullRequestTarget,
    change: PullRequestLabelsChange,
  ) => Effect.Effect<ChangeLabelsResult, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestChecks: (pullRequest: PullRequestTarget) => Effect.Effect<PullRequestChecks, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestFiles: (
    pullRequest: PullRequestTarget,
    request?: PullRequestFilesReadRequest,
  ) => Effect.Effect<PullRequestFiles, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestCommits: (pullRequest: PullRequestTarget) => Effect.Effect<PullRequestCommits, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestTimeline: (
    pullRequest: PullRequestTarget,
    before: string | null,
  ) => Effect.Effect<PullRequestTimeline, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestCommitFiles: (
    pullRequest: PullRequestTarget,
    sha: string,
    request?: PullRequestCommitFilesReadRequest,
  ) => Effect.Effect<PullRequestCommitFiles, ForgeError | ForgePullRequestNotFound | ForgeCommitNotFound>
  readonly pullRequestViewedFiles: (
    pullRequest: PullRequestTarget,
    request?: PullRequestViewedFilesReadRequest,
  ) => Effect.Effect<PullRequestViewedFiles, ForgeError | ForgePullRequestNotFound>
  readonly setPullRequestFileViewed: (
    pullRequest: PullRequestTarget,
    write: PullRequestFileViewedWrite,
  ) => Effect.Effect<PullRequestFileViewedResult, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestForBranch: (request: BranchPullRequestRequest) => Effect.Effect<BranchPullRequestAnswer, ForgeError | ForgeRepositoryNotFound>
  readonly pullRequestTargetFromUrl: (url: URL) => Option.Option<PullRequestTarget>
  readonly runAction: (
    pullRequest: PullRequestTarget,
    action: PullRequestAction,
  ) => Effect.Effect<PullRequestActionResult, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestActivity: (
    pullRequest: PullRequestTarget,
    request?: PullRequestActivityRequest,
  ) => Effect.Effect<PullRequestActivityRead, ForgeError | ForgePullRequestNotFound>
  readonly reviewThreadComments: (
    pullRequest: PullRequestTarget,
    threadId: string,
    cursor: string,
  ) => Effect.Effect<ReviewThreadCommentsPage, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestReactors: (
    pullRequest: PullRequestTarget,
    subjectId: string | null,
  ) => Effect.Effect<PullRequestReactors, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestImage: (
    pullRequest: PullRequestTarget,
    image: PullRequestImageRef,
  ) => Effect.Effect<PullRequestImageResult, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestChangedImage: (
    pullRequest: PullRequestTarget,
    request: PullRequestChangedImageRequest,
  ) => Effect.Effect<PullRequestChangedImage, ForgeError | ForgePullRequestNotFound>
  readonly pullRequestFileText: (pullRequest: PullRequestTarget, request: PullRequestFileTextRequest) => Effect.Effect<PullRequestFileText, ForgeError>
  readonly pullRequestFileDiff: (pullRequest: PullRequestTarget, request: PullRequestFileDiffRequest) => Effect.Effect<PullRequestFileDiff, ForgeError>
  readonly reviewerCandidates: (pullRequest: PullRequestTarget, search: string) => Effect.Effect<ReviewerCandidates, ForgeError | ForgePullRequestNotFound>
  readonly writingCompletion: (
    pullRequest: PullRequestTarget,
    request: { readonly kind: CompletionKind; readonly search: string },
  ) => Effect.Effect<WritingCompletion, ForgeError | ForgePullRequestNotFound>
  readonly runReviewWrite: (
    pullRequest: PullRequestTarget,
    write: PullRequestReviewWrite,
  ) => Effect.Effect<PullRequestReviewResult, ForgeError | ForgePullRequestNotFound>
  readonly editPullRequestText: (
    pullRequest: PullRequestTarget,
    edit: PullRequestTextEdit,
  ) => Effect.Effect<PullRequestTextEditResult, ForgeError | ForgePullRequestNotFound>
}
