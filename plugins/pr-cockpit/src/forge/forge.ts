import { type Contribution, contribute, type EachContribution } from '@notrecode/kernel/contribution'
import type { ApprovalRequired, InvalidInput, InvokeError, OperationDenied, PlanDrift, ResolutionError } from '@notrecode/kernel/errors'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation, defineOperation } from '@notrecode/kernel/operation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Match, Option, Schema } from 'effect'
import { BranchPullRequest } from '../domain/branch-pull-request.ts'
import { ForgeCapabilities } from '../domain/forge-capabilities.ts'
import { ForgeLinks } from '../domain/forge-links.ts'
import { ForgeRateLimit } from '../domain/forge-rate-limit.ts'
import { ForgeHost, RepositoryRef } from '../domain/forge-repository.ts'
import { ForgeSignInReason } from '../domain/forge-sign-in.ts'
import { PullRequestAction, PullRequestActionResult } from '../domain/pull-request-action.ts'
import { PullRequestActivity, ReviewThreadCommentsPage } from '../domain/pull-request-activity.ts'
import { PullRequestChecks } from '../domain/pull-request-checks.ts'
import { PullRequestCommitFiles, PullRequestCommitFilesReadRequest, PullRequestCommits } from '../domain/pull-request-commits.ts'
import { PullRequestDetail } from '../domain/pull-request-detail.ts'
import { PullRequestFileDiff, PullRequestFileDiffRequest } from '../domain/pull-request-file-diff.ts'
import { PullRequestFiles, PullRequestFilesReadRequest } from '../domain/pull-request-files.ts'
import { PullRequestFileText, PullRequestFileTextRequest } from '../domain/pull-request-file-text.ts'
import { PullRequestFilterOptionKind, PullRequestFilterOptions } from '../domain/pull-request-filter-options.ts'
import { PullRequestFilters } from '../domain/pull-request-filters.ts'
import { ChangeLabelsResult, PullRequestLabelCandidates, PullRequestLabelsChange } from '../domain/pull-request-labels.ts'
import { PullRequestChangedImage, PullRequestChangedImageRequest, PullRequestImageRef, PullRequestImageResult } from '../domain/pull-request-image.ts'
import { PullRequestReactors } from '../domain/pull-request-reactors.ts'
import { PullRequestReviewResult, PullRequestReviewWrite, ReviewerCandidates } from '../domain/pull-request-review.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { PullRequestTextEdit, PullRequestTextEditResult } from '../domain/pull-request-text-edit.ts'
import { PullRequestTimeline } from '../domain/pull-request-timeline.ts'
import {
  PullRequestFileViewedResult,
  PullRequestFileViewedWrite,
  PullRequestViewedFiles,
  PullRequestViewedFilesReadRequest,
} from '../domain/pull-request-viewed-files.ts'
import { PullRequestListEntry } from '../domain/pull-request.ts'
import { CompletionKind, WritingCompletion } from '../domain/writing-completion.ts'

export class ForgeSignInRequired extends Schema.TaggedError<ForgeSignInRequired, { readonly brand: unique symbol }>()('ForgeSignInRequired', {
  host: ForgeHost,
  reason: ForgeSignInReason,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ForgeRequestFailed extends Schema.TaggedError<ForgeRequestFailed, { readonly brand: unique symbol }>()('ForgeRequestFailed', {
  host: ForgeHost,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check that the forge is reachable and your sign-in is still valid, then refresh.'))),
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

const ForgeViewer = Schema.Struct({ login: Schema.String })
type ForgeViewer = typeof ForgeViewer.Type

export const PullRequestSearchRequest = Schema.Struct({
  repositories: Schema.Array(RepositoryRef),
  filters: PullRequestFilters,
  limit: Schema.Number,
  after: Schema.Option(Schema.String),
})
export type PullRequestSearchRequest = typeof PullRequestSearchRequest.Type

export const PullRequestSearchEnd = Schema.TaggedUnion({
  Everything: {},
  UpdatedAt: { updatedAt: Schema.DateTimeUtcFromString },
})
export type PullRequestSearchEnd = typeof PullRequestSearchEnd.Type

export const PullRequestSearchReadEnd = Schema.Struct({
  repositories: Schema.Array(RepositoryRef),
  end: PullRequestSearchEnd,
})
export type PullRequestSearchReadEnd = typeof PullRequestSearchReadEnd.Type

export const PullRequestSearchPage = Schema.Struct({
  entries: Schema.Array(PullRequestListEntry),
  totalCount: Schema.Number,
  cursor: Schema.Option(Schema.String),
  rateLimit: Schema.Option(ForgeRateLimit),
  readEnds: Schema.Array(PullRequestSearchReadEnd),
})
export type PullRequestSearchPage = typeof PullRequestSearchPage.Type

export const PullRequestFilterOptionsRequest = Schema.Struct({
  kind: PullRequestFilterOptionKind,
  repositories: Schema.Array(RepositoryRef),
  search: Schema.String,
  limit: Schema.Number,
})
export type PullRequestFilterOptionsRequest = typeof PullRequestFilterOptionsRequest.Type

export const PullRequestFilterOptionsAnswer = Schema.Struct({
  options: PullRequestFilterOptions,
  rateLimit: Schema.Option(ForgeRateLimit),
})
export type PullRequestFilterOptionsAnswer = typeof PullRequestFilterOptionsAnswer.Type

export const RepositoryLookup = Schema.TaggedUnion({
  Visible: { forkParent: Schema.Option(RepositoryRef) },
  NotVisible: { message: Schema.String },
})
export type RepositoryLookup = typeof RepositoryLookup.Type

// oxlint-disable-next-line antislop/no-export-bag -- the forge plugin subpath: schemas, errors, registerForge and forgeStrategyOf are the contract host plugins import
export const forkParentOfLookup = (lookup: RepositoryLookup): Option.Option<RepositoryRef> => (lookup._tag === 'Visible' ? lookup.forkParent : Option.none())

export const BranchPullRequestRequest = Schema.Struct({
  repository: RepositoryRef,
  headRepository: RepositoryRef,
  headBranch: Schema.String,
})
export type BranchPullRequestRequest = typeof BranchPullRequestRequest.Type

export const BranchPullRequestAnswer = Schema.Struct({
  pullRequest: Schema.NullOr(BranchPullRequest),
  rateLimit: Schema.Option(ForgeRateLimit),
})
export type BranchPullRequestAnswer = typeof BranchPullRequestAnswer.Type

export const PullRequestActivityCursors = Schema.Struct({
  comments: Schema.NullOr(Schema.String),
  reviews: Schema.NullOr(Schema.String),
  threads: Schema.NullOr(Schema.String),
})
export type PullRequestActivityCursors = typeof PullRequestActivityCursors.Type

const PullRequestActivityContinuation = Schema.Struct({
  depth: Schema.Number,
  activity: PullRequestActivity,
  cursors: PullRequestActivityCursors,
})
type PullRequestActivityContinuation = typeof PullRequestActivityContinuation.Type

export const PullRequestActivityRequest = Schema.Struct({
  depth: Schema.optionalKey(Schema.Number),
  from: Schema.optionalKey(PullRequestActivityContinuation),
})
export type PullRequestActivityRequest = typeof PullRequestActivityRequest.Type

export const PullRequestActivityRead = Schema.Struct({
  activity: PullRequestActivity,
  cursors: PullRequestActivityCursors,
  continued: Schema.Boolean,
})
export type PullRequestActivityRead = typeof PullRequestActivityRead.Type

export const ForgeDescriptor = Schema.Struct({
  host: ForgeHost,
  sshOnlyHosts: Schema.Array(ForgeHost),
  forgeName: Schema.String,
  capabilities: ForgeCapabilities,
  fileListLimit: Schema.Int,
  links: ForgeLinks,
})
export type ForgeDescriptor = typeof ForgeDescriptor.Type

const WritingCompletionRequest = Schema.Struct({
  kind: CompletionKind,
  search: Schema.String,
})
type WritingCompletionRequest = typeof WritingCompletionRequest.Type

export interface ForgeStrategy {
  readonly host: ForgeHost
  readonly sshOnlyHosts: ReadonlyArray<ForgeHost>
  readonly forgeName: string
  readonly capabilities: ForgeCapabilities
  readonly fileListLimit: number
  readonly links: ForgeLinks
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
  readonly pullRequestTargetFromUrl: (url: URL) => Effect.Effect<Option.Option<PullRequestTarget>, ForgeError>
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
    request: WritingCompletionRequest,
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

const ForgeReadError = Schema.Union([ForgeSignInRequired, ForgeRequestFailed])
const ForgePullRequestError = Schema.Union([ForgeSignInRequired, ForgeRequestFailed, ForgePullRequestNotFound])
const ForgeBranchError = Schema.Union([ForgeSignInRequired, ForgeRequestFailed, ForgeRepositoryNotFound])
const ForgeCommitFilesError = Schema.Union([ForgeSignInRequired, ForgeRequestFailed, ForgePullRequestNotFound, ForgeCommitNotFound])

export const prCockpitForgeHosts = defineOperation({
  id: 'prCockpit.forge.hosts',
  kind: 'query',
  description:
    'The code hosts PR Cockpit has a forge strategy for, each with its capabilities, changed-file list limit and link patterns. Empty until a host plugin is loaded. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(ForgeDescriptor),
})

export const prCockpitForgeViewer = defineOperation({
  id: 'prCockpit.forge.viewer',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the signed-in viewer of one forge, or why sign-in is needed. Read-only.',
  input: Schema.Struct({ host: ForgeHost }),
  output: ForgeViewer,
  error: ForgeReadError,
  matchKey: input => input.host,
})

const prCockpitForgeLookUpRepository = defineOperation({
  id: 'prCockpit.forge.lookUpRepository',
  kind: 'query',
  seam: true,
  description: 'Internal seam: whether one repository is visible to the signed-in viewer of its forge, and its fork parent when visible. Read-only.',
  input: Schema.Struct({ host: ForgeHost, repository: RepositoryRef }),
  output: RepositoryLookup,
  error: ForgeReadError,
  matchKey: input => input.host,
})

const prCockpitForgeListPullRequests = defineOperation({
  id: 'prCockpit.forge.listPullRequests',
  kind: 'query',
  seam: true,
  description: 'Internal seam: one page of pull requests matching a search on one forge, with its rate limit and read ends. Read-only.',
  input: Schema.Struct({ host: ForgeHost, request: PullRequestSearchRequest }),
  output: PullRequestSearchPage,
  error: ForgeReadError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestFilterOptions = defineOperation({
  id: 'prCockpit.forge.pullRequestFilterOptions',
  kind: 'query',
  seam: true,
  description: 'Internal seam: author or label candidates for a pull request filter search on one forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, request: PullRequestFilterOptionsRequest }),
  output: PullRequestFilterOptionsAnswer,
  error: ForgeReadError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestDetail = defineOperation({
  id: 'prCockpit.forge.pullRequestDetail',
  kind: 'query',
  seam: true,
  description: 'Internal seam: one pull request’s detail from its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget }),
  output: PullRequestDetail,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgeLabelCandidates = defineOperation({
  id: 'prCockpit.forge.labelCandidates',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the labels a repository offers for one pull request. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget }),
  output: PullRequestLabelCandidates,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

export const prCockpitForgeChangeLabels = defineOperation({
  id: 'prCockpit.forge.changeLabels',
  kind: 'mutation',
  seam: true,
  personOnly: 'change the labels in PR Cockpit',
  description: 'Internal seam: adds and removes labels on one pull request at its forge. Runs only when the person asked.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, change: PullRequestLabelsChange }),
  output: ChangeLabelsResult,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestChecks = defineOperation({
  id: 'prCockpit.forge.pullRequestChecks',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the checks of one pull request at its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget }),
  output: PullRequestChecks,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestFiles = defineOperation({
  id: 'prCockpit.forge.pullRequestFiles',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the changed files of one pull request at its forge, or one page of them. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, request: Schema.optionalKey(PullRequestFilesReadRequest) }),
  output: PullRequestFiles,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestCommits = defineOperation({
  id: 'prCockpit.forge.pullRequestCommits',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the commits of one pull request at its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget }),
  output: PullRequestCommits,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestTimeline = defineOperation({
  id: 'prCockpit.forge.pullRequestTimeline',
  kind: 'query',
  seam: true,
  description: 'Internal seam: one page of a pull request’s timeline at its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, before: Schema.NullOr(Schema.String) }),
  output: PullRequestTimeline,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestCommitFiles = defineOperation({
  id: 'prCockpit.forge.pullRequestCommitFiles',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the files one commit of a pull request changed, or one page of them. Read-only.',
  input: Schema.Struct({
    host: ForgeHost,
    pullRequest: PullRequestTarget,
    sha: Schema.String,
    request: Schema.optionalKey(PullRequestCommitFilesReadRequest),
  }),
  output: PullRequestCommitFiles,
  error: ForgeCommitFilesError,
  matchKey: input => input.host,
})

export const prCockpitForgePullRequestViewedFiles = defineOperation({
  id: 'prCockpit.forge.pullRequestViewedFiles',
  kind: 'query',
  seam: true,
  description: 'Internal seam: which files of one pull request are marked as viewed at its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, request: Schema.optionalKey(PullRequestViewedFilesReadRequest) }),
  output: PullRequestViewedFiles,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

export const prCockpitForgeSetPullRequestFileViewed = defineOperation({
  id: 'prCockpit.forge.setPullRequestFileViewed',
  kind: 'mutation',
  seam: true,
  personOnly: 'mark the file viewed or unviewed in PR Cockpit',
  description: 'Internal seam: marks or unmarks one file of a pull request as viewed at its forge. Runs only when the person asked.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, write: PullRequestFileViewedWrite }),
  output: PullRequestFileViewedResult,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestForBranch = defineOperation({
  id: 'prCockpit.forge.pullRequestForBranch',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the pull request a branch opened at its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, request: BranchPullRequestRequest }),
  output: BranchPullRequestAnswer,
  error: ForgeBranchError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestTargetFromUrl = defineOperation({
  id: 'prCockpit.forge.pullRequestTargetFromUrl',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the pull request target a URL names on this forge, when it names one. Read-only.',
  input: Schema.Struct({ host: ForgeHost, url: Schema.URLFromString }),
  output: Schema.Option(PullRequestTarget),
  error: ForgeReadError,
  matchKey: input => input.host,
})

export const prCockpitForgeRunAction = defineOperation({
  id: 'prCockpit.forge.runAction',
  kind: 'mutation',
  seam: true,
  personOnly: 'confirm the action on the pull request in PR Cockpit',
  description: 'Internal seam: runs one action on a pull request at its forge. Runs only when the person asked.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, action: PullRequestAction }),
  output: PullRequestActionResult,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestActivity = defineOperation({
  id: 'prCockpit.forge.pullRequestActivity',
  kind: 'query',
  seam: true,
  description: 'Internal seam: one page of a pull request’s comments, reviews and threads at its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, request: Schema.optionalKey(PullRequestActivityRequest) }),
  output: PullRequestActivityRead,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgeReviewThreadComments = defineOperation({
  id: 'prCockpit.forge.reviewThreadComments',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the later comments of one review thread on a pull request. Read-only.',
  input: Schema.Struct({
    host: ForgeHost,
    pullRequest: PullRequestTarget,
    threadId: Schema.String,
    cursor: Schema.String,
  }),
  output: ReviewThreadCommentsPage,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestReactors = defineOperation({
  id: 'prCockpit.forge.pullRequestReactors',
  kind: 'query',
  seam: true,
  description: 'Internal seam: who reacted to a pull request or one of its remarks. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, subjectId: Schema.NullOr(Schema.String) }),
  output: PullRequestReactors,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestImage = defineOperation({
  id: 'prCockpit.forge.pullRequestImage',
  kind: 'query',
  seam: true,
  description: 'Internal seam: one image shown in a pull request text at its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, image: PullRequestImageRef }),
  output: PullRequestImageResult,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestChangedImage = defineOperation({
  id: 'prCockpit.forge.pullRequestChangedImage',
  kind: 'query',
  seam: true,
  description: 'Internal seam: both sides of an image file a pull request changes, at its forge. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, request: PullRequestChangedImageRequest }),
  output: PullRequestChangedImage,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestFileText = defineOperation({
  id: 'prCockpit.forge.pullRequestFileText',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the text of one changed file of a pull request at a revision. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, request: PullRequestFileTextRequest }),
  output: PullRequestFileText,
  error: ForgeReadError,
  matchKey: input => input.host,
})

const prCockpitForgePullRequestFileDiff = defineOperation({
  id: 'prCockpit.forge.pullRequestFileDiff',
  kind: 'query',
  seam: true,
  description: 'Internal seam: the diff of one changed file of a pull request. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, request: PullRequestFileDiffRequest }),
  output: PullRequestFileDiff,
  error: ForgeReadError,
  matchKey: input => input.host,
})

const prCockpitForgeReviewerCandidates = defineOperation({
  id: 'prCockpit.forge.reviewerCandidates',
  kind: 'query',
  seam: true,
  description: 'Internal seam: who a review of one pull request may be asked of, matching a search. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, search: Schema.String }),
  output: ReviewerCandidates,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

const prCockpitForgeWritingCompletion = defineOperation({
  id: 'prCockpit.forge.writingCompletion',
  kind: 'query',
  seam: true,
  description: 'Internal seam: mentions or references completing a writing search on one pull request. Read-only.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, request: WritingCompletionRequest }),
  output: WritingCompletion,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

export const prCockpitForgeRunReviewWrite = defineOperation({
  id: 'prCockpit.forge.runReviewWrite',
  kind: 'mutation',
  seam: true,
  personOnly: 'submit the comment or review action in PR Cockpit',
  description: 'Internal seam: writes one review action or comment to a pull request at its forge. Runs only when the person asked.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, write: PullRequestReviewWrite }),
  output: PullRequestReviewResult,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

export const prCockpitForgeEditPullRequestText = defineOperation({
  id: 'prCockpit.forge.editPullRequestText',
  kind: 'mutation',
  seam: true,
  personOnly: 'save the title or description in PR Cockpit',
  description: 'Internal seam: edits one pull request’s title or description at its forge. Runs only when the person asked.',
  input: Schema.Struct({ host: ForgeHost, pullRequest: PullRequestTarget, edit: PullRequestTextEdit }),
  output: PullRequestTextEditResult,
  error: ForgePullRequestError,
  matchKey: input => input.host,
})

type ForgeStrategyMethodName = Exclude<keyof ForgeStrategy, keyof ForgeDescriptor>

const forgeMethodOperations = {
  viewer: prCockpitForgeViewer,
  lookUpRepository: prCockpitForgeLookUpRepository,
  listPullRequests: prCockpitForgeListPullRequests,
  pullRequestFilterOptions: prCockpitForgePullRequestFilterOptions,
  pullRequestDetail: prCockpitForgePullRequestDetail,
  labelCandidates: prCockpitForgeLabelCandidates,
  changeLabels: prCockpitForgeChangeLabels,
  pullRequestChecks: prCockpitForgePullRequestChecks,
  pullRequestFiles: prCockpitForgePullRequestFiles,
  pullRequestCommits: prCockpitForgePullRequestCommits,
  pullRequestTimeline: prCockpitForgePullRequestTimeline,
  pullRequestCommitFiles: prCockpitForgePullRequestCommitFiles,
  pullRequestViewedFiles: prCockpitForgePullRequestViewedFiles,
  setPullRequestFileViewed: prCockpitForgeSetPullRequestFileViewed,
  pullRequestForBranch: prCockpitForgePullRequestForBranch,
  pullRequestTargetFromUrl: prCockpitForgePullRequestTargetFromUrl,
  runAction: prCockpitForgeRunAction,
  pullRequestActivity: prCockpitForgePullRequestActivity,
  reviewThreadComments: prCockpitForgeReviewThreadComments,
  pullRequestReactors: prCockpitForgePullRequestReactors,
  pullRequestImage: prCockpitForgePullRequestImage,
  pullRequestChangedImage: prCockpitForgePullRequestChangedImage,
  pullRequestFileText: prCockpitForgePullRequestFileText,
  pullRequestFileDiff: prCockpitForgePullRequestFileDiff,
  reviewerCandidates: prCockpitForgeReviewerCandidates,
  writingCompletion: prCockpitForgeWritingCompletion,
  runReviewWrite: prCockpitForgeRunReviewWrite,
  editPullRequestText: prCockpitForgeEditPullRequestText,
} satisfies Record<ForgeStrategyMethodName, AnyOperation>

export const prCockpitForgeOperations: ReadonlyArray<AnyOperation> = [prCockpitForgeHosts, ...Object.values(forgeMethodOperations)]

const descriptorOf = (strategy: ForgeStrategy): ForgeDescriptor =>
  ForgeDescriptor.make({
    host: strategy.host,
    sshOnlyHosts: strategy.sshOnlyHosts,
    forgeName: strategy.forgeName,
    capabilities: strategy.capabilities,
    fileListLimit: strategy.fileListLimit,
    links: strategy.links,
  })

/**
 * The contributions that register a host plugin's forge strategy: its row in `prCockpit.forge.hosts` and one keyed impl
 * per `prCockpit.forge.*` method, matched on its host. Each applies only while the core plugin is loaded.
 */
export const registerForge = (strategy: ForgeStrategy): ReadonlyArray<EachContribution> => {
  const host = strategy.host
  const name = `forge-${host}`
  const contributions: ReadonlyArray<Contribution> = [
    contribute(prCockpitForgeHosts).finalize({
      name,
      map: hosts => Effect.succeed([...hosts.filter(entry => entry.host !== host), descriptorOf(strategy)]),
    }),
    contribute(prCockpitForgeViewer).impl({ name, match: { keys: [host] }, run: () => strategy.viewer }),
    contribute(prCockpitForgeLookUpRepository).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.lookUpRepository(input.repository),
    }),
    contribute(prCockpitForgeListPullRequests).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.listPullRequests(input.request),
    }),
    contribute(prCockpitForgePullRequestFilterOptions).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestFilterOptions(input.request),
    }),
    contribute(prCockpitForgePullRequestDetail).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestDetail(input.pullRequest),
    }),
    contribute(prCockpitForgeLabelCandidates).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.labelCandidates(input.pullRequest),
    }),
    contribute(prCockpitForgeChangeLabels).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.changeLabels(input.pullRequest, input.change),
    }),
    contribute(prCockpitForgePullRequestChecks).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestChecks(input.pullRequest),
    }),
    contribute(prCockpitForgePullRequestFiles).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestFiles(input.pullRequest, input.request),
    }),
    contribute(prCockpitForgePullRequestCommits).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestCommits(input.pullRequest),
    }),
    contribute(prCockpitForgePullRequestTimeline).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestTimeline(input.pullRequest, input.before),
    }),
    contribute(prCockpitForgePullRequestCommitFiles).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestCommitFiles(input.pullRequest, input.sha, input.request),
    }),
    contribute(prCockpitForgePullRequestViewedFiles).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestViewedFiles(input.pullRequest, input.request),
    }),
    contribute(prCockpitForgeSetPullRequestFileViewed).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.setPullRequestFileViewed(input.pullRequest, input.write),
    }),
    contribute(prCockpitForgePullRequestForBranch).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestForBranch(input.request),
    }),
    contribute(prCockpitForgePullRequestTargetFromUrl).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestTargetFromUrl(input.url),
    }),
    contribute(prCockpitForgeRunAction).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.runAction(input.pullRequest, input.action),
    }),
    contribute(prCockpitForgePullRequestActivity).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestActivity(input.pullRequest, input.request),
    }),
    contribute(prCockpitForgeReviewThreadComments).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.reviewThreadComments(input.pullRequest, input.threadId, input.cursor),
    }),
    contribute(prCockpitForgePullRequestReactors).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestReactors(input.pullRequest, input.subjectId),
    }),
    contribute(prCockpitForgePullRequestImage).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestImage(input.pullRequest, input.image),
    }),
    contribute(prCockpitForgePullRequestChangedImage).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestChangedImage(input.pullRequest, input.request),
    }),
    contribute(prCockpitForgePullRequestFileText).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestFileText(input.pullRequest, input.request),
    }),
    contribute(prCockpitForgePullRequestFileDiff).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.pullRequestFileDiff(input.pullRequest, input.request),
    }),
    contribute(prCockpitForgeReviewerCandidates).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.reviewerCandidates(input.pullRequest, input.search),
    }),
    contribute(prCockpitForgeWritingCompletion).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.writingCompletion(input.pullRequest, input.request),
    }),
    contribute(prCockpitForgeRunReviewWrite).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.runReviewWrite(input.pullRequest, input.write),
    }),
    contribute(prCockpitForgeEditPullRequestText).impl({
      name,
      match: { keys: [host] },
      run: input => strategy.editPullRequestText(input.pullRequest, input.edit),
    }),
  ]
  return contributions.map(whenLoaded)
}

const requestFailedOf = (host: ForgeHost, error: InvokeError): ForgeRequestFailed =>
  new ForgeRequestFailed({
    host,
    message: messageOfInvokeError(error),
    ...(error.hint === undefined ? {} : { hint: error.hint }),
  })

const messageOfInvokeError = (error: InvokeError): string =>
  Match.valueTags(error, {
    OperationDenied: error => error.reason,
    ApprovalRequired: error => error.reason,
    ResolutionError: error => error.message,
    InvalidInput: error => error.message,
    PlanDrift: error => `pinned plan drift: expected ${error.expected}, got ${error.actual}`,
  })

type ForgeReadErrors = typeof ForgeReadError.Type
type ForgePullRequestErrors = typeof ForgePullRequestError.Type
type ForgeBranchErrors = typeof ForgeBranchError.Type
type ForgeCommitFilesErrors = typeof ForgeCommitFilesError.Type

const kernelErrorCases = (host: ForgeHost) => ({
  OperationDenied: (error: OperationDenied) => Effect.fail(requestFailedOf(host, error)),
  ApprovalRequired: (error: ApprovalRequired) => Effect.fail(requestFailedOf(host, error)),
  ResolutionError: (error: ResolutionError) => Effect.fail(requestFailedOf(host, error)),
  InvalidInput: (error: InvalidInput) => Effect.fail(requestFailedOf(host, error)),
  PlanDrift: (error: PlanDrift) => Effect.fail(requestFailedOf(host, error)),
})

const translateReadErrors = <A>(host: ForgeHost, effect: Effect.Effect<A, ForgeReadErrors | InvokeError>): Effect.Effect<A, ForgeReadErrors> =>
  effect.pipe(Effect.catchTags(kernelErrorCases(host)))

const translatePullRequestErrors = <A>(
  host: ForgeHost,
  effect: Effect.Effect<A, ForgePullRequestErrors | InvokeError>,
): Effect.Effect<A, ForgePullRequestErrors> => effect.pipe(Effect.catchTags(kernelErrorCases(host)))

const translateBranchErrors = <A>(host: ForgeHost, effect: Effect.Effect<A, ForgeBranchErrors | InvokeError>): Effect.Effect<A, ForgeBranchErrors> =>
  effect.pipe(Effect.catchTags(kernelErrorCases(host)))

const translateCommitFilesErrors = <A>(
  host: ForgeHost,
  effect: Effect.Effect<A, ForgeCommitFilesErrors | InvokeError>,
): Effect.Effect<A, ForgeCommitFilesErrors> => effect.pipe(Effect.catchTags(kernelErrorCases(host)))

/**
 * The way back from a descriptor: a forge strategy whose methods call the registered `prCockpit.forge.*` operations.
 * A method’s own tagged errors pass through; any kernel error becomes `ForgeRequestFailed` with its message and hint.
 */
export const forgeStrategyOf = (descriptor: ForgeDescriptor, kernel: KernelShape): ForgeStrategy => {
  const host = descriptor.host
  const read = <A>(effect: Effect.Effect<A, ForgeReadErrors | InvokeError>) => translateReadErrors(host, effect)
  const pullRequest = <A>(effect: Effect.Effect<A, ForgePullRequestErrors | InvokeError>) => translatePullRequestErrors(host, effect)
  const branch = <A>(effect: Effect.Effect<A, ForgeBranchErrors | InvokeError>) => translateBranchErrors(host, effect)
  const commitFiles = <A>(effect: Effect.Effect<A, ForgeCommitFilesErrors | InvokeError>) => translateCommitFilesErrors(host, effect)
  return {
    host,
    sshOnlyHosts: descriptor.sshOnlyHosts,
    forgeName: descriptor.forgeName,
    capabilities: descriptor.capabilities,
    fileListLimit: descriptor.fileListLimit,
    links: descriptor.links,
    viewer: read(kernel.invoke(prCockpitForgeViewer, { host })),
    lookUpRepository: repository => read(kernel.invoke(prCockpitForgeLookUpRepository, { host, repository })),
    listPullRequests: request => read(kernel.invoke(prCockpitForgeListPullRequests, { host, request })),
    pullRequestFilterOptions: request => read(kernel.invoke(prCockpitForgePullRequestFilterOptions, { host, request })),
    pullRequestDetail: target => pullRequest(kernel.invoke(prCockpitForgePullRequestDetail, { host, pullRequest: target })),
    labelCandidates: target => pullRequest(kernel.invoke(prCockpitForgeLabelCandidates, { host, pullRequest: target })),
    changeLabels: (target, change) => pullRequest(kernel.invoke(prCockpitForgeChangeLabels, { host, pullRequest: target, change })),
    pullRequestChecks: target => pullRequest(kernel.invoke(prCockpitForgePullRequestChecks, { host, pullRequest: target })),
    pullRequestFiles: (target, request) =>
      pullRequest(kernel.invoke(prCockpitForgePullRequestFiles, { host, pullRequest: target, ...(request === undefined ? {} : { request }) })),
    pullRequestCommits: target => pullRequest(kernel.invoke(prCockpitForgePullRequestCommits, { host, pullRequest: target })),
    pullRequestTimeline: (target, before) => pullRequest(kernel.invoke(prCockpitForgePullRequestTimeline, { host, pullRequest: target, before })),
    pullRequestCommitFiles: (target, sha, request) =>
      commitFiles(
        kernel.invoke(prCockpitForgePullRequestCommitFiles, {
          host,
          pullRequest: target,
          sha,
          ...(request === undefined ? {} : { request }),
        }),
      ),
    pullRequestViewedFiles: (target, request) =>
      pullRequest(kernel.invoke(prCockpitForgePullRequestViewedFiles, { host, pullRequest: target, ...(request === undefined ? {} : { request }) })),
    setPullRequestFileViewed: (target, write) => pullRequest(kernel.invoke(prCockpitForgeSetPullRequestFileViewed, { host, pullRequest: target, write })),
    pullRequestForBranch: request => branch(kernel.invoke(prCockpitForgePullRequestForBranch, { host, request })),
    pullRequestTargetFromUrl: url => read(kernel.invoke(prCockpitForgePullRequestTargetFromUrl, { host, url })),
    runAction: (target, action) => pullRequest(kernel.invoke(prCockpitForgeRunAction, { host, pullRequest: target, action })),
    pullRequestActivity: (target, request) =>
      pullRequest(kernel.invoke(prCockpitForgePullRequestActivity, { host, pullRequest: target, ...(request === undefined ? {} : { request }) })),
    reviewThreadComments: (target, threadId, cursor) =>
      pullRequest(kernel.invoke(prCockpitForgeReviewThreadComments, { host, pullRequest: target, threadId, cursor })),
    pullRequestReactors: (target, subjectId) => pullRequest(kernel.invoke(prCockpitForgePullRequestReactors, { host, pullRequest: target, subjectId })),
    pullRequestImage: (target, image) => pullRequest(kernel.invoke(prCockpitForgePullRequestImage, { host, pullRequest: target, image })),
    pullRequestChangedImage: (target, request) => pullRequest(kernel.invoke(prCockpitForgePullRequestChangedImage, { host, pullRequest: target, request })),
    pullRequestFileText: (target, request) => read(kernel.invoke(prCockpitForgePullRequestFileText, { host, pullRequest: target, request })),
    pullRequestFileDiff: (target, request) => read(kernel.invoke(prCockpitForgePullRequestFileDiff, { host, pullRequest: target, request })),
    reviewerCandidates: (target, search) => pullRequest(kernel.invoke(prCockpitForgeReviewerCandidates, { host, pullRequest: target, search })),
    writingCompletion: (target, request) => pullRequest(kernel.invoke(prCockpitForgeWritingCompletion, { host, pullRequest: target, request })),
    runReviewWrite: (target, write) => pullRequest(kernel.invoke(prCockpitForgeRunReviewWrite, { host, pullRequest: target, write })),
    editPullRequestText: (target, edit) => pullRequest(kernel.invoke(prCockpitForgeEditPullRequestText, { host, pullRequest: target, edit })),
  }
}
