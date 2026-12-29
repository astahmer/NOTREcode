import { DateTime, Effect, Option, Schema } from 'effect'
import { preferredBranchPullRequest } from '../../src/domain/branch-pull-request.ts'
import type { ForgeCapabilities } from '../../src/domain/forge-capabilities.ts'
import type { ForgeRateLimit } from '../../src/domain/forge-rate-limit.ts'
import { ForgeHost, repositoryKey, repositorySlug } from '../../src/domain/forge-repository.ts'
import type { RepositoryRef } from '../../src/domain/forge-repository.ts'
import type { PullRequestAction, PullRequestActionResult } from '../../src/domain/pull-request-action.ts'
import type { PullRequestActivity, PullRequestComment } from '../../src/domain/pull-request-activity.ts'
import type { PullRequestReactors } from '../../src/domain/pull-request-reactors.ts'
import { makePullRequestChecks } from '../../src/domain/pull-request-checks.ts'
import type { PullRequestCheck } from '../../src/domain/pull-request-checks.ts'
import type { PullRequestDetail } from '../../src/domain/pull-request-detail.ts'
import {
  PULL_REQUEST_FILES_FIRST_PAGES,
  PULL_REQUEST_FILES_PAGE_LIMIT,
  PULL_REQUEST_FILES_PAGE_SIZE,
  isRepositoryFilePath,
  withinPatchLimit,
} from '../../src/domain/pull-request-files.ts'
import type { PullRequestFile, PullRequestFilesReadRequest } from '../../src/domain/pull-request-files.ts'
import type { PullRequestCommitFilesReadRequest } from '../../src/domain/pull-request-commits.ts'
import { decodeFileText, fileTextRevisionOf } from '../../src/domain/pull-request-file-text.ts'
import { diffFileSectionBytes, validateFileDiffPatch } from '../../src/domain/pull-request-file-diff.ts'
import type { PullRequestFileDiff, PullRequestFileDiffRequest } from '../../src/domain/pull-request-file-diff.ts'
import type { PullRequestFileText, PullRequestFileTextRequest } from '../../src/domain/pull-request-file-text.ts'
import { mergePullRequestFilterOptions } from '../../src/domain/pull-request-filter-options.ts'
import { matchesPullRequestFilters } from '../../src/domain/pull-request-filters.ts'
import { changedImagePlanOf, IMAGE_BYTE_LIMIT, imageSideOf, isGitLfsPointer } from '../../src/domain/pull-request-image.ts'
import type {
  ChangedImageSide,
  ChangedImageSidePlan,
  PullRequestChangedImage,
  PullRequestChangedImageRequest,
  PullRequestImage,
  PullRequestImageRef,
  PullRequestImageText,
} from '../../src/domain/pull-request-image.ts'
import { pullRequestLabelsChangeRefusal } from '../../src/domain/pull-request-labels.ts'
import type { ChangeLabelsResult, LabelChangeRefusal, PullRequestLabelCandidate, PullRequestLabelsChange } from '../../src/domain/pull-request-labels.ts'
import { pullRequestReviewWriteRefusal } from '../../src/domain/pull-request-review.ts'
import type { PullRequestReviewResult, PullRequestReviewWrite, ReviewerCandidate } from '../../src/domain/pull-request-review.ts'
import { matchesMention, referenceNumberFor, withoutGitHubSearchSyntax } from '../../src/domain/writing-completion.ts'
import type { CompletionKind, MentionSuggestion, ReferenceSuggestion, WritingCompletion } from '../../src/domain/writing-completion.ts'
import type { PullRequestTimeline } from '../../src/domain/pull-request-timeline.ts'
import type { PullRequestFileViewedWrite, PullRequestViewedFilesReadRequest, ViewedFileState } from '../../src/domain/pull-request-viewed-files.ts'
import {
  PullRequestTarget as PullRequestTargetSchema,
  pullRequestTargetKey,
  pullRequestTargetOf,
  repositoryOfTarget,
} from '../../src/domain/pull-request-target.ts'
import type { PullRequestTextEdit, PullRequestTextEditResult } from '../../src/domain/pull-request-text-edit.ts'
import type { PullRequestTarget } from '../../src/domain/pull-request-target.ts'
import { PullRequestNumber } from '../../src/domain/pull-request.ts'
import type { PullRequestAuthor, PullRequestLabel, PullRequestListEntry } from '../../src/domain/pull-request.ts'
import { ForgeCommitNotFound, ForgePullRequestNotFound, ForgeRepositoryNotFound, ForgeRequestFailed } from '../../src/server/forge/forge-strategy.ts'
import type {
  BranchPullRequestAnswer,
  BranchPullRequestRequest,
  ForgeError,
  ForgeStrategy,
  PullRequestActivityRead,
  PullRequestActivityRequest,
  PullRequestFilterOptionsAnswer,
  PullRequestFilterOptionsRequest,
  PullRequestSearchPage,
  PullRequestSearchReadEnd,
  PullRequestSearchRequest,
  RepositoryLookup,
} from '../../src/server/forge/forge-strategy.ts'
import { imageMediaTypeOf } from '../../src/server/github/github-image-bytes.ts'
import { noInMemoryPullRequestCommits, readInMemoryPullRequestCommitFiles, readInMemoryPullRequestCommits } from './in-memory-pull-request-commits.ts'
import type { InMemoryCommit, InMemoryPullRequestCommits } from './in-memory-pull-request-commits.ts'
import { applyInMemoryReviewWrite } from './in-memory-review-writes.ts'
import { applyInMemoryFileViewedWrite, noInMemoryViewedFiles, readInMemoryViewedFiles } from './in-memory-viewed-files.ts'

interface InMemoryAssociatedPullRequestUse {
  readonly number: number
  readonly repository?: string
}

interface InMemoryBranchDeletion {
  readonly pullRequest: PullRequestTarget
  readonly branchExists?: boolean
  readonly headSha?: string
  readonly defaultBranch?: string | null
  readonly protected?: boolean
  readonly headUses?: ReadonlyArray<number>
  readonly baseUses?: ReadonlyArray<number>
  readonly associatedUses?: ReadonlyArray<number | InMemoryAssociatedPullRequestUse>
  readonly headUsesCut?: boolean
  readonly baseUsesCut?: boolean
  readonly associatedUsesCut?: boolean
  readonly baseHeadUses?: ReadonlyArray<number>
  readonly baseHeadUsesCut?: boolean
}

export interface InMemoryForgeOptions {
  readonly host?: string
  readonly sshOnlyHosts?: ReadonlyArray<string>
  readonly forgeName?: string
  readonly capabilities?: ForgeCapabilities
  readonly viewer: string | ForgeError
  readonly pullRequests?: ReadonlyArray<PullRequestListEntry>
  readonly branchDeletions?: ReadonlyArray<InMemoryBranchDeletion>
  /** Numbers of pull requests whose review is requested from a team of the viewer: as on GitHub, only a search for review requests tells. */
  readonly teamReviewRequests?: ReadonlyArray<number>
  readonly failSearch?: (request: PullRequestSearchRequest) => ForgeError | undefined
  readonly forkParents?: ReadonlyArray<{ readonly fork: RepositoryRef; readonly parent: RepositoryRef }>
  readonly hiddenRepositories?: ReadonlyArray<RepositoryRef>
  readonly appliesFilters?: boolean
  readonly repositoriesPerSearch?: number
  readonly rateLimit?: ForgeRateLimit
  readonly details?: ReadonlyArray<PullRequestDetail>
  readonly checks?: ReadonlyArray<{ readonly pullRequest: PullRequestTarget; readonly checks: ReadonlyArray<PullRequestCheck> }>
  readonly files?: ReadonlyArray<{ readonly pullRequest: PullRequestTarget; readonly files: ReadonlyArray<PullRequestFile> }>
  readonly commits?: ReadonlyArray<{
    readonly pullRequest: PullRequestTarget
    readonly commits: ReadonlyArray<InMemoryCommit>
    readonly truncated?: boolean
  }>
  readonly timelines?: ReadonlyArray<{
    readonly pullRequest: PullRequestTarget
    readonly timeline: PullRequestTimeline | ((before: string | null) => PullRequestTimeline)
  }>
  readonly failTimeline?: (request: { readonly pullRequest: PullRequestTarget; readonly before: string | null }) => ForgeError | undefined
  readonly viewedFiles?: ReadonlyArray<{
    readonly pullRequest: PullRequestTarget
    readonly states: Readonly<Record<string, ViewedFileState>>
    readonly truncated?: boolean
  }>
  readonly viewedFileWriteRefusal?: string
  readonly activities?: ReadonlyArray<{ readonly pullRequest: PullRequestTarget; readonly activity: PullRequestActivity }>
  readonly laterThreadComments?: ReadonlyArray<{ readonly threadId: string; readonly comments: ReadonlyArray<PullRequestComment> }>
  readonly reactors?: ReadonlyArray<{ readonly pullRequest: PullRequestTarget; readonly subjectId: string | null; readonly reactors: PullRequestReactors }>
  readonly failReactors?: (input: { readonly pullRequest: PullRequestTarget; readonly subjectId: string | null }) => ForgeError | undefined
  readonly images?: ReadonlyArray<PullRequestImageRef & { readonly pullRequest: PullRequestTarget; readonly image: PullRequestImage }>
  readonly contents?: ReadonlyArray<{
    readonly repository: RepositoryRef
    readonly commit: string
    readonly path: string
    readonly bytes: Uint8Array
  }>
  readonly fileDiffs?: ReadonlyArray<{
    readonly repository: RepositoryRef
    readonly from: string | null
    readonly to: string
    readonly text: string
  }>
  readonly baseShas?: ReadonlyArray<{ readonly pullRequest: PullRequestTarget; readonly baseSha: string }>
  readonly mergeBases?: ReadonlyArray<{
    readonly repository: RepositoryRef
    readonly baseSha: string
    readonly headSha: string
    readonly mergeBaseSha: string | null
  }>
  readonly reviewerCandidates?: ReadonlyArray<ReviewerCandidate>
  readonly labelCandidates?: ReadonlyArray<PullRequestLabelCandidate>
  readonly labelsHasMore?: boolean
  readonly failLabelCandidates?: (pullRequest: PullRequestTarget) => ForgeError | undefined
  readonly writingPeople?: ReadonlyArray<MentionSuggestion>
  readonly writingReferences?: ReadonlyArray<ReferenceSuggestion & { readonly updatedAt?: number }>
  readonly failWritingCompletion?: (request: { readonly kind: CompletionKind; readonly search: string }) => ForgeError | undefined
  readonly filterOptions?: ReadonlyArray<{
    readonly repository: RepositoryRef
    readonly authors?: ReadonlyArray<PullRequestAuthor>
    readonly labels?: ReadonlyArray<PullRequestLabel>
  }>
  readonly failFilterOptions?: (request: PullRequestFilterOptionsRequest) => ForgeError | undefined
}

interface InMemoryReviewWrite {
  readonly pullRequest: PullRequestTarget
  readonly write: PullRequestReviewWrite
}

interface InMemoryActionRun {
  readonly pullRequest: PullRequestTarget
  readonly action: PullRequestAction
}

interface InMemoryTextEdit {
  readonly pullRequest: PullRequestTarget
  readonly edit: PullRequestTextEdit
}

interface InMemoryCommitFilesRead {
  readonly pullRequest: PullRequestTarget
  readonly sha: string
}

interface InMemoryChangedImageRead {
  readonly pullRequest: PullRequestTarget
  readonly request: PullRequestChangedImageRequest
}

interface InMemoryTimelineRead {
  readonly pullRequest: PullRequestTarget
  readonly before: string | null
}

interface InMemoryActivityRead {
  readonly pullRequest: PullRequestTarget
  readonly depth: number
  readonly continued: boolean
}

interface InMemoryLabelChangeRun {
  readonly pullRequest: PullRequestTarget
  readonly change: PullRequestLabelsChange
}

interface InMemoryFileTextRead {
  readonly pullRequest: PullRequestTarget
  readonly request: PullRequestFileTextRequest
}

interface InMemoryFileDiffRead {
  readonly pullRequest: PullRequestTarget
  readonly request: PullRequestFileDiffRequest
}

export interface InMemoryForgeStrategy {
  readonly strategy: ForgeStrategy
  readonly searches: () => ReadonlyArray<PullRequestSearchRequest>
  readonly filterOptionReads: () => ReadonlyArray<PullRequestFilterOptionsRequest>
  readonly detailReads: () => ReadonlyArray<PullRequestTarget>
  readonly checksReads: () => ReadonlyArray<PullRequestTarget>
  readonly filesReads: () => ReadonlyArray<PullRequestTarget>
  readonly commitsReads: () => ReadonlyArray<PullRequestTarget>
  readonly timelineReads: () => ReadonlyArray<InMemoryTimelineRead>
  readonly commitFilesReads: () => ReadonlyArray<InMemoryCommitFilesRead>
  readonly changedImageReads: () => ReadonlyArray<InMemoryChangedImageRead>
  readonly fileTextReads: () => ReadonlyArray<InMemoryFileTextRead>
  readonly fileDiffReads: () => ReadonlyArray<InMemoryFileDiffRead>
  readonly viewedFilesReads: () => ReadonlyArray<PullRequestTarget>
  readonly branchLookups: () => ReadonlyArray<BranchPullRequestRequest>
  readonly updateDetail: (detail: PullRequestDetail) => void
  readonly updateChecks: (pullRequest: PullRequestTarget, checks: ReadonlyArray<PullRequestCheck>) => void
  readonly actionRuns: () => ReadonlyArray<InMemoryActionRun>
  readonly answerNextAction: (answer: PullRequestActionResult | ForgeError) => void
  readonly activityReads: () => ReadonlyArray<PullRequestTarget>
  readonly activityRequests: () => ReadonlyArray<InMemoryActivityRead>
  readonly reactorReads: () => ReadonlyArray<{ readonly pullRequest: PullRequestTarget; readonly subjectId: string | null }>
  readonly labelCandidateReads: () => ReadonlyArray<PullRequestTarget>
  readonly labelChangeRuns: () => ReadonlyArray<InMemoryLabelChangeRun>
  readonly answerNextChangeLabels: (answer: ChangeLabelsResult | ForgeError) => void
  readonly reviewWrites: () => ReadonlyArray<InMemoryReviewWrite>
  readonly answerNextReviewWrite: (answer: PullRequestReviewResult | ForgeError) => void
  readonly textEdits: () => ReadonlyArray<InMemoryTextEdit>
  readonly answerNextTextEdit: (answer: PullRequestTextEditResult | ForgeError) => void
}

const decodeOffsetCursor = Schema.decodeOption(Schema.FiniteFromString)

const branchInUseMessage = (number: number, repository: string | undefined, pullRequestRepository: string): string => {
  const reference = repository !== undefined && repository.toLowerCase() !== pullRequestRepository.toLowerCase() ? `${repository}#${number}` : `#${number}`
  return `Pull request ${reference} is still open and uses this branch.`
}

const cutRepositories = (repositories: ReadonlyArray<RepositoryRef>, size: number | undefined): ReadonlyArray<ReadonlyArray<RepositoryRef>> => {
  if (size === undefined) {
    return [repositories]
  }
  const batches: Array<ReadonlyArray<RepositoryRef>> = []
  for (let start = 0; start < repositories.length; start += size) {
    batches.push(repositories.slice(start, start + size))
  }
  return batches
}

const PULL_REQUEST_PATH = /^\/(?<owner>[^/]+)\/(?<name>[^/]+)\/pull\/(?<number>\d{1,9})(?:\/.*)?$/u
const decodeTarget = Schema.decodeUnknownOption(PullRequestTargetSchema)

const emptyActivity: PullRequestActivity = {
  headSha: '',
  comments: [],
  reviews: [],
  threads: [],
  reactions: [],
  permissions: { comment: true, verdicts: ['comment', 'approve', 'request-changes'], requestReviewers: true, approvalCounts: true },
  truncated: false,
  commentsTruncated: false,
  threadsTruncated: false,
  reviewsTruncated: false,
  commentsTotalCount: 0,
  reviewsTotalCount: 0,
  threadsTotalCount: 0,
}

const asTeamReviewRequest = (entry: PullRequestListEntry, request: PullRequestSearchRequest): PullRequestListEntry => ({
  ...entry,
  involvement: request.filters.involvement === 'reviewing' ? 'review-requested' : 'other',
})

const sameText = (left: PullRequestImageText, right: PullRequestImageText): boolean => {
  switch (left._tag) {
    case 'Description':
      return right._tag === 'Description'
    case 'Remark':
      return right._tag === 'Remark' && left.id === right.id
    case 'Unsent':
      return right._tag === 'Unsent'
  }
}

export const makeInMemoryForgeStrategy = (options: InMemoryForgeOptions): InMemoryForgeStrategy => {
  const host = ForgeHost.make(options.host ?? 'github.com')
  const forgeName = options.forgeName ?? 'In-memory forge'
  const searches: Array<PullRequestSearchRequest> = []
  const filterOptionReads: Array<PullRequestFilterOptionsRequest> = []
  const hidden = new Set((options.hiddenRepositories ?? []).map(repositoryKey))
  const listedPullRequests = [...(options.pullRequests ?? [])]
  const viewer = typeof options.viewer === 'string' ? Effect.succeed({ login: options.viewer }) : Effect.fail(options.viewer)

  const listPullRequests = (request: PullRequestSearchRequest) =>
    Effect.gen(function* () {
      searches.push(request)
      yield* viewer
      const failure = options.failSearch?.(request)
      if (failure !== undefined) {
        return yield* failure
      }

      const inScope = new Set(request.repositories.map(repositoryKey))
      const scoped = listedPullRequests
        .flatMap(entry =>
          inScope.has(repositoryKey(entry.repository))
            ? [options.teamReviewRequests?.includes(entry.number) === true ? asTeamReviewRequest(entry, request) : entry]
            : [],
        )
        .filter(entry => options.appliesFilters === false || matchesPullRequestFilters(entry, request.filters))
      const batches = cutRepositories(request.repositories, options.repositoriesPerSearch).map(repositories => {
        const keys = new Set(repositories.map(repositoryKey))
        return {
          repositories,
          entries: scoped
            .filter(entry => keys.has(repositoryKey(entry.repository)))
            .toSorted((left, right) => right.updatedAt.epochMilliseconds - left.updatedAt.epochMilliseconds),
        }
      })
      const matching = batches.flatMap(batch => batch.entries)
      const offset = Option.getOrElse(Option.flatMap(request.after, decodeOffsetCursor), () => 0)
      const end = offset + request.limit
      const entries = matching.slice(offset, end)
      const sliceEnd = offset + entries.length
      let nextStart = 0
      const placedBatches = batches.map(batch => {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- start must snapshot nextStart before it advances for the next batch
        const start = nextStart
        nextStart += batch.entries.length
        return { ...batch, start, end: nextStart }
      })
      const last = entries.at(-1)
      const readEnds = placedBatches.flatMap((batch): ReadonlyArray<PullRequestSearchReadEnd> => {
        const beforePage = batch.entries.length === 0 ? batch.start < offset : batch.end <= offset
        if (beforePage || batch.start >= end) {
          return []
        }
        if (batch.end <= sliceEnd) {
          return [{ repositories: batch.repositories, end: { _tag: 'Everything' } }]
        }
        return last === undefined ? [] : [{ repositories: batch.repositories, end: { _tag: 'UpdatedAt', updatedAt: last.updatedAt } }]
      })
      const page: PullRequestSearchPage = {
        entries,
        totalCount: matching.length,
        cursor: end < matching.length ? Option.some(String(end)) : Option.none(),
        rateLimit: Option.fromUndefinedOr(options.rateLimit),
        readEnds,
      }
      return page
    })

  const pullRequestFilterOptions = (request: PullRequestFilterOptionsRequest) =>
    Effect.gen(function* () {
      filterOptionReads.push(request)
      yield* viewer
      const failure = options.failFilterOptions?.(request)
      if (failure !== undefined) {
        return yield* failure
      }

      const inScope = new Set(request.repositories.map(repositoryKey))
      const sought = request.search.toLowerCase()
      const reads = (options.filterOptions ?? [])
        .filter(offer => inScope.has(repositoryKey(offer.repository)) && !hidden.has(repositoryKey(offer.repository)))
        .map(offer => ({
          authors: request.kind === 'authors' ? (offer.authors ?? []).filter(author => author.login.toLowerCase().includes(sought)) : [],
          labels: request.kind === 'labels' ? (offer.labels ?? []).filter(label => label.name.toLowerCase().includes(sought)) : [],
          truncated: false,
        }))
      const answer: PullRequestFilterOptionsAnswer = {
        options: mergePullRequestFilterOptions(reads, request.limit),
        rateLimit: Option.fromUndefinedOr(options.rateLimit),
      }
      return answer
    })

  const lookUpRepository = (repository: RepositoryRef): Effect.Effect<RepositoryLookup> =>
    Effect.succeed(
      hidden.has(repositoryKey(repository))
        ? { _tag: 'NotVisible', message: `In-memory forge shows no repository ${repositoryKey(repository)}` }
        : {
            _tag: 'Visible',
            forkParent: Option.fromUndefinedOr(options.forkParents?.find(fork => repositoryKey(fork.fork) === repositoryKey(repository))?.parent),
          },
    )

  const details = new Map((options.details ?? []).map(detail => [pullRequestTargetKey(pullRequestTargetOf(detail)), detail]))
  const checks = new Map((options.checks ?? []).map(entry => [pullRequestTargetKey(entry.pullRequest), entry.checks]))
  const files = new Map((options.files ?? []).map(entry => [pullRequestTargetKey(entry.pullRequest), entry.files]))
  const commits = new Map<string, InMemoryPullRequestCommits>(
    (options.commits ?? []).map(entry => [pullRequestTargetKey(entry.pullRequest), { commits: entry.commits, truncated: entry.truncated ?? false }]),
  )
  const timelines = new Map((options.timelines ?? []).map(entry => [pullRequestTargetKey(entry.pullRequest), entry.timeline]))
  const viewedFiles = new Map(
    (options.viewedFiles ?? []).map(entry => [pullRequestTargetKey(entry.pullRequest), { states: { ...entry.states }, truncated: entry.truncated ?? false }]),
  )
  const filesReads: Array<PullRequestTarget> = []
  const commitsReads: Array<PullRequestTarget> = []
  const timelineReads: Array<InMemoryTimelineRead> = []
  const commitFilesReads: Array<InMemoryCommitFilesRead> = []
  const viewedFilesReads: Array<PullRequestTarget> = []
  const detailReads: Array<PullRequestTarget> = []
  const checksReads: Array<PullRequestTarget> = []

  const findDetail = (pullRequest: PullRequestTarget) =>
    Effect.flatMap(viewer, () => {
      const detail = details.get(pullRequestTargetKey(pullRequest))
      return detail === undefined
        ? Effect.fail(new ForgePullRequestNotFound({ pullRequest, message: `In-memory forge shows no pull request ${pullRequestTargetKey(pullRequest)}` }))
        : Effect.succeed(detail)
    })

  const pullRequestDetail = (pullRequest: PullRequestTarget) =>
    Effect.suspend(() => {
      detailReads.push(pullRequest)
      return findDetail(pullRequest)
    })

  const labelCandidateReads: Array<PullRequestTarget> = []
  const labelChangeRuns: Array<InMemoryLabelChangeRun> = []
  let nextChangeLabelsAnswer: ChangeLabelsResult | ForgeError | undefined
  const labelCatalog: ReadonlyArray<PullRequestLabelCandidate> = options.labelCandidates ?? []

  const labelCandidates = (pullRequest: PullRequestTarget) =>
    Effect.suspend(() => {
      labelCandidateReads.push(pullRequest)
      const failure = options.failLabelCandidates?.(pullRequest)
      if (failure !== undefined) {
        return Effect.fail(failure)
      }
      return Effect.map(findDetail(pullRequest), detail => {
        const listedNames = new Set(labelCatalog.map(label => label.name))
        const missing = detail.labels.filter(label => !listedNames.has(label.name)).map(label => ({ name: label.name, color: label.color, description: null }))
        return { labels: [...missing, ...labelCatalog], hasMore: options.labelsHasMore === true }
      })
    })

  const changeLabels = (
    pullRequest: PullRequestTarget,
    change: PullRequestLabelsChange,
  ): Effect.Effect<ChangeLabelsResult, ForgeError | ForgePullRequestNotFound> =>
    Effect.suspend(() => {
      labelChangeRuns.push({ pullRequest, change })
      // oxlint-disable-next-line antislop/no-passthrough-variable -- scripted must snapshot nextChangeLabelsAnswer before it is reset
      const scripted = nextChangeLabelsAnswer
      nextChangeLabelsAnswer = undefined
      if (scripted !== undefined) {
        return scripted._tag === 'ForgeSignInRequired' || scripted._tag === 'ForgeRequestFailed' ? Effect.fail(scripted) : Effect.succeed(scripted)
      }
      return Effect.map(findDetail(pullRequest), (detail): ChangeLabelsResult => {
        const refusal = pullRequestLabelsChangeRefusal({ viewerMayLabel: detail.viewerMayLabel, forgeName, number: detail.number })
        if (refusal !== null) {
          return { _tag: 'NotPermitted', message: refusal }
        }
        const labels = new Map(detail.labels.map(label => [label.name, label]))
        const repositoryLabels = new Map<string, { readonly name: string; readonly color: string }>()
        for (const label of labelCatalog) {
          repositoryLabels.set(label.name.toLowerCase(), label)
        }
        for (const known of details.values()) {
          for (const label of known.labels) {
            if (!repositoryLabels.has(label.name.toLowerCase())) {
              repositoryLabels.set(label.name.toLowerCase(), label)
            }
          }
        }
        const refused: Array<LabelChangeRefusal> = []
        for (const name of change.add) {
          const existing = repositoryLabels.get(name.toLowerCase())
          if (existing === undefined) {
            refused.push({ name, change: 'add', message: `this repository has no label named ${name}` })
          } else if (!labels.has(existing.name)) {
            labels.set(existing.name, { name: existing.name, color: existing.color })
          }
        }
        for (const name of change.remove) {
          const found = [...labels.keys()].find(candidate => candidate.toLowerCase() === name.toLowerCase())
          if (found !== undefined) {
            labels.delete(found)
          }
        }
        details.set(pullRequestTargetKey(pullRequestTargetOf(detail)), { ...detail, labels: [...labels.values()] })
        return refused.length === 0 ? { _tag: 'Done' } : { _tag: 'PartlyChanged', refused }
      })
    })

  const pullRequestChecks = (pullRequest: PullRequestTarget) =>
    Effect.suspend(() => {
      checksReads.push(pullRequest)
      return Effect.map(findDetail(pullRequest), detail => makePullRequestChecks(detail.headSha, checks.get(pullRequestTargetKey(pullRequest)) ?? []))
    })

  const pullRequestFiles = (pullRequest: PullRequestTarget, request: PullRequestFilesReadRequest = {}) =>
    Effect.suspend(() => {
      filesReads.push(pullRequest)
      if (request.page !== undefined && (request.page < 1 || request.page > PULL_REQUEST_FILES_PAGE_LIMIT)) {
        return Effect.fail(
          new ForgeRequestFailed({
            host,
            message: `In-memory forge changed files request refused: page ${request.page} is outside 1 to ${PULL_REQUEST_FILES_PAGE_LIMIT}`,
          }),
        )
      }
      if (request.page !== undefined && request.expectedHeadSha === undefined) {
        return Effect.fail(new ForgeRequestFailed({ host, message: 'In-memory forge changed files request refused: expectedHeadSha is missing' }))
      }
      const all = files.get(pullRequestTargetKey(pullRequest)) ?? []
      const pageOf = (page: number) => withinPatchLimit(all.slice((page - 1) * PULL_REQUEST_FILES_PAGE_SIZE, page * PULL_REQUEST_FILES_PAGE_SIZE))
      return Effect.map(findDetail(pullRequest), detail => {
        if (request.page !== undefined) {
          if (request.expectedHeadSha !== detail.headSha) {
            return { files: [], truncated: false, headSha: detail.headSha }
          }
          const page = pageOf(request.page)
          return { files: page, truncated: page.length === PULL_REQUEST_FILES_PAGE_SIZE, headSha: detail.headSha }
        }
        const pages: Array<ReadonlyArray<PullRequestFile>> = []
        let truncated = false
        for (let page = 1; page <= PULL_REQUEST_FILES_FIRST_PAGES; page += 1) {
          const read = pageOf(page)
          pages.push(read)
          truncated = read.length === PULL_REQUEST_FILES_PAGE_SIZE
          if (!truncated) {
            break
          }
        }
        return { files: pages.flat(), truncated, headSha: detail.headSha }
      })
    })

  const pullRequestCommits = (pullRequest: PullRequestTarget) =>
    Effect.suspend(() => {
      commitsReads.push(pullRequest)
      return Effect.map(findDetail(pullRequest), detail =>
        readInMemoryPullRequestCommits(commits.get(pullRequestTargetKey(pullRequest)) ?? noInMemoryPullRequestCommits, detail.headSha),
      )
    })

  const pullRequestTimeline = (pullRequest: PullRequestTarget, before: string | null) =>
    Effect.suspend(() => {
      timelineReads.push({ pullRequest, before })
      return Effect.flatMap(findDetail(pullRequest), () => {
        const failure = options.failTimeline?.({ pullRequest, before })
        if (failure !== undefined) {
          return Effect.fail(failure)
        }
        const timeline = timelines.get(pullRequestTargetKey(pullRequest))
        if (timeline === undefined) {
          return Effect.succeed({ events: [], hasEarlier: false, earlierCursor: null })
        }
        return Effect.succeed(typeof timeline === 'function' ? timeline(before) : timeline)
      })
    })

  const pullRequestCommitFiles = (pullRequest: PullRequestTarget, sha: string, request: PullRequestCommitFilesReadRequest = {}) =>
    Effect.suspend(() => {
      commitFilesReads.push({ pullRequest, sha })
      if (request.page !== undefined && (request.page < 1 || request.page > PULL_REQUEST_FILES_PAGE_LIMIT)) {
        return Effect.fail(
          new ForgeRequestFailed({
            host,
            message: `In-memory forge commit files request refused: page ${request.page} is outside 1 to ${PULL_REQUEST_FILES_PAGE_LIMIT}`,
          }),
        )
      }
      return Effect.flatMap(findDetail(pullRequest), () => {
        const found = readInMemoryPullRequestCommitFiles(commits.get(pullRequestTargetKey(pullRequest)) ?? noInMemoryPullRequestCommits, sha, request)
        return found === null
          ? Effect.fail(
              new ForgeCommitNotFound({
                pullRequest,
                sha,
                message: `In-memory forge shows no commit ${sha} of pull request ${pullRequestTargetKey(pullRequest)}`,
              }),
            )
          : Effect.succeed(found)
      })
    })

  const pullRequestViewedFiles = (pullRequest: PullRequestTarget, request: PullRequestViewedFilesReadRequest = {}) =>
    Effect.suspend(() => {
      viewedFilesReads.push(pullRequest)
      return Effect.map(findDetail(pullRequest), detail =>
        readInMemoryViewedFiles(viewedFiles.get(pullRequestTargetKey(pullRequest)) ?? noInMemoryViewedFiles, detail.headSha, request.after),
      )
    })

  const setPullRequestFileViewed = (pullRequest: PullRequestTarget, write: PullRequestFileViewedWrite) =>
    Effect.suspend(() =>
      Effect.map(findDetail(pullRequest), detail => {
        const key = pullRequestTargetKey(pullRequest)
        const current = viewedFiles.get(key) ?? noInMemoryViewedFiles
        const written = applyInMemoryFileViewedWrite(current, write, {
          headSha: detail.headSha,
          refusal: options.viewedFileWriteRefusal ?? null,
        })
        viewedFiles.set(key, written.files)
        return written.result
      }),
    )
  const branchLookups: Array<BranchPullRequestRequest> = []

  const pullRequestForBranch = (request: BranchPullRequestRequest) =>
    Effect.suspend(() => {
      branchLookups.push(request)
      return Effect.flatMap(viewer, () => {
        if (hidden.has(repositoryKey(request.repository))) {
          return Effect.fail(
            new ForgeRepositoryNotFound({
              repository: request.repository,
              message: `In-memory forge shows no repository ${repositoryKey(request.repository)}`,
            }),
          )
        }
        const candidates = [...details.values()].flatMap(detail =>
          repositoryKey(detail.repository) === repositoryKey(request.repository) &&
          detail.headBranch === request.headBranch &&
          detail.headRepositoryOwner?.toLowerCase() === request.headRepository.owner.toLowerCase()
            ? [{ entry: detail, closedAt: detail.closedAt ?? detail.mergedAt }]
            : [],
        )
        const answer: BranchPullRequestAnswer = { pullRequest: preferredBranchPullRequest(candidates), rateLimit: Option.fromUndefinedOr(options.rateLimit) }
        return Effect.succeed(answer)
      })
    })

  const pullRequestTargetFromUrl = (url: URL): Option.Option<PullRequestTarget> => {
    const groups = url.hostname.toLowerCase() === host ? PULL_REQUEST_PATH.exec(url.pathname)?.groups : undefined
    return groups === undefined ? Option.none() : decodeTarget({ host, repository: `${groups.owner}/${groups.name}`, number: Number(groups.number) })
  }

  const actionRuns: Array<InMemoryActionRun> = []
  let nextActionAnswer: PullRequestActionResult | ForgeError | undefined

  const done: PullRequestActionResult = { _tag: 'Done' }

  const applyAction = Effect.fnUntraced(function* (detail: PullRequestDetail, action: PullRequestAction) {
    const may = detail.merge.viewerPermissions
    const key = pullRequestTargetKey(pullRequestTargetOf(detail))
    const slug = repositorySlug(detail.repository)
    if (action._tag === 'ready') {
      if (!detail.isDraft) {
        return done
      }
      if (!may.includes('ready')) {
        return { _tag: 'NotPermitted', message: 'In-memory forge: the viewer may not mark this pull request ready' } satisfies PullRequestActionResult
      }
      details.set(key, { ...detail, isDraft: false, merge: { ...detail.merge, status: 'clean' } })
      return done
    }
    if (action._tag === 'close' || action._tag === 'reopen') {
      if (detail.state === 'merged') {
        return {
          _tag: 'Blocked',
          message: `${slug}#${detail.number} is already merged.`,
        } satisfies PullRequestActionResult
      }
      const already = action._tag === 'close' ? detail.state === 'closed' : detail.state === 'open'
      if (already) {
        return done
      }
      if (!may.includes(action._tag)) {
        return {
          _tag: 'NotPermitted',
          message: `In-memory forge: the viewer may not ${action._tag} this pull request`,
        } satisfies PullRequestActionResult
      }
      const now = yield* DateTime.now
      details.set(key, {
        ...detail,
        state: action._tag === 'close' ? 'closed' : 'open',
        closedAt: action._tag === 'close' ? now : null,
        updatedAt: now,
      })
      return done
    }
    if (action._tag === 'enable-auto-merge') {
      if (detail.headSha !== action.expectedHeadSha) {
        return { _tag: 'HeadMoved', headSha: detail.headSha } satisfies PullRequestActionResult
      }
      if (detail.state === 'merged') {
        return { _tag: 'Blocked', message: `${slug}#${detail.number} is already merged.` } satisfies PullRequestActionResult
      }
      if (detail.state === 'closed') {
        return {
          _tag: 'Blocked',
          message: `${slug}#${detail.number} is closed: reopen it before enabling auto-merge.`,
        } satisfies PullRequestActionResult
      }
      if (detail.isDraft) {
        return { _tag: 'Blocked', message: 'In-memory forge: the pull request is a draft' } satisfies PullRequestActionResult
      }
      if (detail.autoMerge?.method === action.method) {
        return done
      }
      if (!may.includes('enable-auto-merge')) {
        return {
          _tag: 'NotPermitted',
          message: 'In-memory forge: the viewer may not enable auto-merge on this pull request',
        } satisfies PullRequestActionResult
      }
      if (!detail.merge.autoMergeAllowed) {
        return { _tag: 'Blocked', message: `In-memory forge: ${slug} does not allow auto-merge` } satisfies PullRequestActionResult
      }
      if (detail.mergeability === 'conflicting' || detail.merge.status === 'conflicting') {
        return { _tag: 'Blocked', message: 'In-memory forge: the branch conflicts with its base' } satisfies PullRequestActionResult
      }
      if (!detail.merge.allowedMergeMethods.includes(action.method)) {
        return { _tag: 'Blocked', message: `In-memory forge: the repository does not allow ${action.method}` } satisfies PullRequestActionResult
      }
      if (detail.merge.status === 'clean' || detail.merge.status === 'unstable') {
        return {
          _tag: 'Blocked',
          message: `In-memory forge: ${slug}#${detail.number} can be merged now, so auto-merge is not enabled`,
        } satisfies PullRequestActionResult
      }
      const now = yield* DateTime.now
      details.set(key, { ...detail, autoMerge: { method: action.method }, updatedAt: now })
      return done
    }
    if (action._tag === 'disable-auto-merge') {
      if (detail.state === 'merged') {
        return { _tag: 'Blocked', message: `${slug}#${detail.number} is already merged.` } satisfies PullRequestActionResult
      }
      if (!may.includes('disable-auto-merge')) {
        return {
          _tag: 'NotPermitted',
          message: 'In-memory forge: the viewer may not disable auto-merge on this pull request',
        } satisfies PullRequestActionResult
      }
      if (detail.autoMerge === null) {
        return done
      }
      const now = yield* DateTime.now
      details.set(key, { ...detail, autoMerge: null, updatedAt: now })
      return done
    }
    if (action._tag === 'delete-branch') {
      if (detail.state === 'open') {
        return {
          _tag: 'Blocked',
          message: `Close or merge pull request #${detail.number} before deleting its source branch.`,
        } satisfies PullRequestActionResult
      }
      const headRepositorySlug = detail.headRepository ?? slug
      if (detail.headRepository === null || detail.headRepository === '' || detail.headBranch === '' || detail.headSha === '') {
        return {
          _tag: 'Blocked',
          message: `GitHub did not report a complete source branch for pull request #${detail.number}.`,
        } satisfies PullRequestActionResult
      }
      const unsafeBranch = 'The source branch is a default or base branch and cannot be deleted here.'
      if (detail.headBranch === detail.baseBranch) {
        return { _tag: 'Blocked', message: unsafeBranch } satisfies PullRequestActionResult
      }
      if (!may.includes('delete-branch')) {
        return {
          _tag: 'NotPermitted',
          message: `Your GitHub permissions on ${headRepositorySlug} do not let you delete branch ${detail.headBranch}.`,
        } satisfies PullRequestActionResult
      }
      const branchDeletion = options.branchDeletions?.find(entry => pullRequestTargetKey(entry.pullRequest) === key)
      if (!(branchDeletion?.branchExists ?? detail.headBranchExists)) {
        return done
      }
      const defaultBranch = branchDeletion?.defaultBranch === undefined ? 'main' : branchDeletion.defaultBranch
      if (defaultBranch === null || detail.headBranch === defaultBranch) {
        return { _tag: 'Blocked', message: unsafeBranch } satisfies PullRequestActionResult
      }
      const branchSha = branchDeletion?.headSha ?? detail.headSha
      if (branchSha === '') {
        return {
          _tag: 'Blocked',
          message: `GitHub did not report the commit of branch ${detail.headBranch} in ${headRepositorySlug}; nothing was deleted.`,
        } satisfies PullRequestActionResult
      }
      if (branchSha !== action.expectedHeadSha) {
        return { _tag: 'Blocked', message: 'The source branch has new commits and was not deleted.' } satisfies PullRequestActionResult
      }
      if (branchDeletion?.protected === true) {
        return {
          _tag: 'Blocked',
          message: `Branch protection on ${headRepositorySlug} does not allow ${detail.headBranch} to be deleted.`,
        } satisfies PullRequestActionResult
      }
      const firstHeadUse = branchDeletion?.headUses?.[0]
      if (firstHeadUse !== undefined) {
        return { _tag: 'Blocked', message: `Pull request #${firstHeadUse} is still open and uses this branch.` } satisfies PullRequestActionResult
      }
      const cutMessage = `GitHub showed more than 100 open pull requests with the branch name ${detail.headBranch}; we could not check them all for one that uses this branch, so nothing was deleted.`
      if (branchDeletion?.headUsesCut === true) {
        return { _tag: 'Blocked', message: cutMessage } satisfies PullRequestActionResult
      }
      const firstBaseUse = branchDeletion?.baseUses?.[0]
      if (firstBaseUse !== undefined) {
        return { _tag: 'Blocked', message: `Pull request #${firstBaseUse} is still open and uses this branch.` } satisfies PullRequestActionResult
      }
      if (branchDeletion?.baseUsesCut === true) {
        return { _tag: 'Blocked', message: cutMessage } satisfies PullRequestActionResult
      }
      const firstAssociatedUse = branchDeletion?.associatedUses?.[0]
      if (firstAssociatedUse !== undefined) {
        const use = typeof firstAssociatedUse === 'number' ? { number: firstAssociatedUse } : firstAssociatedUse
        return {
          _tag: 'Blocked',
          message: branchInUseMessage(use.number, use.repository, slug),
        } satisfies PullRequestActionResult
      }
      if (branchDeletion?.associatedUsesCut === true) {
        return { _tag: 'Blocked', message: cutMessage } satisfies PullRequestActionResult
      }
      if (headRepositorySlug.toLowerCase() !== slug.toLowerCase()) {
        const firstBaseHeadUse = branchDeletion?.baseHeadUses?.[0]
        if (firstBaseHeadUse !== undefined) {
          return { _tag: 'Blocked', message: `Pull request #${firstBaseHeadUse} is still open and uses this branch.` } satisfies PullRequestActionResult
        }
        if (branchDeletion?.baseHeadUsesCut === true) {
          return { _tag: 'Blocked', message: cutMessage } satisfies PullRequestActionResult
        }
      }
      const now = yield* DateTime.now
      details.set(key, { ...detail, headBranchExists: false, updatedAt: now })
      return done
    }
    if (action._tag === 'revert') {
      if (detail.state !== 'merged') {
        return {
          _tag: 'Blocked',
          message: `In-memory forge: ${slug}#${detail.number} is not merged`,
        } satisfies PullRequestActionResult
      }
      if (!may.includes('revert')) {
        return {
          _tag: 'NotPermitted',
          message: 'In-memory forge: the viewer may not revert this pull request',
        } satisfies PullRequestActionResult
      }
      const now = yield* DateTime.now
      const numbers = [...details.values()].flatMap(other => (repositoryKey(other.repository) === repositoryKey(detail.repository) ? [other.number] : []))
      const number = PullRequestNumber.make(Math.max(detail.number, ...numbers) + 1)
      const created: PullRequestDetail = {
        ...detail,
        number,
        title: `Revert "${detail.title}"`,
        url: `https://${host}/${detail.repository.owner}/${detail.repository.name}/pull/${number}`,
        state: 'open',
        isDraft: false,
        headBranch: `revert-${number}`,
        isCrossRepository: false,
        headRepositoryOwner: detail.repository.owner,
        labels: [],
        checksState: 'none',
        reviewDecision: 'none',
        mergeability: 'mergeable',
        changeSize: null,
        involvement: 'other',
        createdAt: now,
        updatedAt: now,
        body: `Reverts ${detail.url}`,
        reviewers: [],
        commentCount: 0,
        commitCount: 1,
        mergedAt: null,
        closedAt: null,
        merge: { ...detail.merge, status: 'clean' },
        autoMerge: null,
        headRepository: `${detail.repository.owner}/${detail.repository.name}`,
        headBranchExists: true,
      }
      details.set(pullRequestTargetKey(pullRequestTargetOf(created)), created)
      listedPullRequests.push(created)
      return done
    }
    if (detail.headSha !== action.expectedHeadSha) {
      return { _tag: 'HeadMoved', headSha: detail.headSha } satisfies PullRequestActionResult
    }
    if (detail.state === 'merged') {
      return done
    }
    if (detail.state === 'closed') {
      return { _tag: 'Blocked', message: 'In-memory forge: the pull request is closed' } satisfies PullRequestActionResult
    }
    const refusal = !may.includes('merge')
      ? 'In-memory forge: the viewer may not merge this pull request'
      : detail.mergeability === 'conflicting'
        ? 'In-memory forge: the branch conflicts with its base'
        : detail.merge.status === 'blocked'
          ? 'In-memory forge: the repository’s rules block this merge'
          : !detail.merge.allowedMergeMethods.includes(action.method)
            ? `In-memory forge: the repository does not allow ${action.method}`
            : null
    if (refusal !== null) {
      return may.includes('merge')
        ? ({ _tag: 'Blocked', message: refusal } satisfies PullRequestActionResult)
        : ({ _tag: 'NotPermitted', message: refusal } satisfies PullRequestActionResult)
    }
    const now = yield* DateTime.now

    details.set(key, { ...detail, state: 'merged', mergedAt: now, closedAt: now, updatedAt: now })
    return done
  })

  const runAction = (pullRequest: PullRequestTarget, action: PullRequestAction) =>
    Effect.suspend(() => {
      actionRuns.push({ pullRequest, action })
      // oxlint-disable-next-line antislop/no-passthrough-variable -- scripted must snapshot nextActionAnswer before it is reset
      const scripted = nextActionAnswer
      nextActionAnswer = undefined
      if (scripted !== undefined) {
        return scripted._tag === 'ForgeSignInRequired' || scripted._tag === 'ForgeRequestFailed' ? Effect.fail(scripted) : Effect.succeed(scripted)
      }
      return Effect.flatMap(findDetail(pullRequest), detail => applyAction(detail, action))
    })

  const activities = new Map((options.activities ?? []).map(entry => [pullRequestTargetKey(entry.pullRequest), entry.activity]))
  const activityReads: Array<PullRequestTarget> = []
  const activityRequests: Array<InMemoryActivityRead> = []
  const reactorReads: Array<{ readonly pullRequest: PullRequestTarget; readonly subjectId: string | null }> = []
  const reviewWrites: Array<InMemoryReviewWrite> = []
  let nextReviewWriteAnswer: PullRequestReviewResult | ForgeError | undefined
  let candidates = options.reviewerCandidates ?? []
  let writtenRemarks = 0

  const activityOf = (detail: PullRequestDetail): PullRequestActivity => ({
    ...(activities.get(pullRequestTargetKey(pullRequestTargetOf(detail))) ?? emptyActivity),
    headSha: detail.headSha,
  })

  const pullRequestActivity = (
    pullRequest: PullRequestTarget,
    request: PullRequestActivityRequest = {},
  ): Effect.Effect<PullRequestActivityRead, ForgeError | ForgePullRequestNotFound> =>
    Effect.suspend(() => {
      const depth = request.depth ?? 1
      const from = request.from
      activityReads.push(pullRequest)
      activityRequests.push({ pullRequest, depth, continued: from !== undefined })
      return Effect.map(findDetail(pullRequest), detail => {
        const activity = activityOf(detail)
        const continued = from !== undefined && from.activity.headSha === activity.headSha
        const cursors = continued
          ? from.cursors
          : {
              comments: activity.commentsTruncated ? 'in-memory-comments' : null,
              reviews: activity.reviewsTruncated ? 'in-memory-reviews' : null,
              threads: activity.threadsTruncated ? 'in-memory-threads' : null,
            }
        return { activity, cursors, continued }
      })
    })

  const reviewThreadComments = (pullRequest: PullRequestTarget, threadId: string) =>
    Effect.flatMap(findDetail(pullRequest), detail => {
      const later = options.laterThreadComments?.find(entry => entry.threadId === threadId)
      return later === undefined || !activityOf(detail).threads.some(thread => thread.id === threadId)
        ? Effect.fail(new ForgeRequestFailed({ host, message: `In-memory forge shows no review thread ${threadId} with later comments` }))
        : Effect.succeed({ comments: later.comments, nextCommentsCursor: null })
    })

  const pullRequestReactors = (pullRequest: PullRequestTarget, subjectId: string | null) =>
    Effect.suspend(() => {
      reactorReads.push({ pullRequest, subjectId })
      const failure = options.failReactors?.({ pullRequest, subjectId })
      if (failure !== undefined) {
        return Effect.fail(failure)
      }
      const wanted = pullRequestTargetKey(pullRequest)
      const found = options.reactors?.find(entry => pullRequestTargetKey(entry.pullRequest) === wanted && entry.subjectId === subjectId)
      return found === undefined
        ? Effect.fail(new ForgeRequestFailed({ host, message: `In-memory forge shows no reactions for ${subjectId ?? 'the pull request'}` }))
        : Effect.succeed(found.reactors)
    })

  const pullRequestImage = (pullRequest: PullRequestTarget, { text, address }: PullRequestImageRef) =>
    Effect.map(findDetail(pullRequest), () => {
      const image = options.images?.find(
        shown => pullRequestTargetKey(shown.pullRequest) === pullRequestTargetKey(pullRequest) && sameText(shown.text, text) && shown.address === address,
      )?.image
      return image === undefined ? ({ _tag: 'Unavailable', reason: 'missing' } as const) : ({ _tag: 'Found', image } as const)
    })

  const changedImageReads: Array<InMemoryChangedImageRead> = []
  const baseShaOf = new Map((options.baseShas ?? []).map(entry => [pullRequestTargetKey(entry.pullRequest), entry.baseSha]))
  const mergeBaseOf = new Map(
    (options.mergeBases ?? []).map(entry => [JSON.stringify([repositoryKey(entry.repository), entry.baseSha, entry.headSha]), entry.mergeBaseSha]),
  )

  const contentSideOf = (pullRequest: PullRequestTarget, revision: string, path: string): ChangedImageSide => {
    const repository = repositoryOfTarget(pullRequest)
    const found = options.contents?.find(
      content => repositoryKey(content.repository) === repositoryKey(repository) && content.commit === revision && content.path === path,
    )
    if (found === undefined) {
      return { _tag: 'Unavailable', reason: 'missing' }
    }
    if (found.bytes.byteLength > IMAGE_BYTE_LIMIT) {
      return { _tag: 'Unavailable', reason: 'size' }
    }
    if (isGitLfsPointer(found.bytes)) {
      return { _tag: 'Unavailable', reason: 'lfs' }
    }
    const mediaType = imageMediaTypeOf(found.bytes)
    return mediaType === null ? { _tag: 'Unavailable', reason: 'type' } : imageSideOf(mediaType, found.bytes)
  }

  const changedImageSideOf = (pullRequest: PullRequestTarget, plan: ChangedImageSidePlan, path: string): ChangedImageSide => {
    switch (plan._tag) {
      case 'Absent':
        return { _tag: 'Absent' }
      case 'NoRevision':
        return { _tag: 'Unavailable', reason: 'revision' }
      case 'Commit':
        return contentSideOf(pullRequest, plan.sha, path)
      case 'MergeBase': {
        const baseSha = baseShaOf.get(pullRequestTargetKey(pullRequest))
        if (baseSha === undefined) {
          return { _tag: 'Unavailable', reason: 'merge-base' }
        }
        const mergeBase = mergeBaseOf.get(JSON.stringify([repositoryKey(repositoryOfTarget(pullRequest)), baseSha, plan.headSha]))
        if (mergeBase === undefined || mergeBase === null) {
          return { _tag: 'Unavailable', reason: 'merge-base' }
        }
        return contentSideOf(pullRequest, mergeBase, path)
      }
    }
  }

  const pullRequestChangedImage = (pullRequest: PullRequestTarget, request: PullRequestChangedImageRequest) =>
    Effect.gen(function* () {
      changedImageReads.push({ pullRequest, request })
      yield* viewer
      const plan = changedImagePlanOf(request)
      if (plan._tag === 'MalformedPathOrRevision') {
        return yield* new ForgeRequestFailed({
          host,
          message: 'In-memory forge changed image request refused: the path or revision is not valid',
        })
      }

      const answer: PullRequestChangedImage = {
        before: changedImageSideOf(pullRequest, plan.before, plan.beforePath),
        after: changedImageSideOf(pullRequest, plan.after, plan.afterPath),
      }
      return answer
    })

  const fileTextReads: Array<InMemoryFileTextRead> = []

  const pullRequestFileText = (pullRequest: PullRequestTarget, request: PullRequestFileTextRequest) =>
    Effect.gen(function* () {
      fileTextReads.push({ pullRequest, request })
      yield* viewer
      const revision = fileTextRevisionOf(request.shownDiff)
      if (revision === null || !isRepositoryFilePath(request.path)) {
        return yield* new ForgeRequestFailed({
          host,
          message: 'In-memory forge file text request refused: the path or revision is not valid',
        })
      }

      const repository = repositoryOfTarget(pullRequest)
      const found = options.contents?.find(
        content => repositoryKey(content.repository) === repositoryKey(repository) && content.commit === revision && content.path === request.path,
      )
      if (found === undefined) {
        return { _tag: 'Unavailable', reason: 'missing' } as const satisfies PullRequestFileText
      }
      return decodeFileText(found.bytes)
    })

  const fileDiffReads: Array<InMemoryFileDiffRead> = []

  const pagePatchOf = (pullRequest: PullRequestTarget, request: PullRequestFileDiffRequest): PullRequestFileDiff | null => {
    const shown = request.shownDiff
    const key = pullRequestTargetKey(pullRequest)
    if (shown._tag === 'AllChanges') {
      const detail = details.get(key)
      if (detail === undefined || detail.headSha !== shown.headSha) {
        return null
      }
      const listed = (files.get(key) ?? []).find(file => file.path === request.path)
      if (listed === undefined) {
        return null
      }
      return listed.patch === null ? null : validateFileDiffPatch(listed.patch, request)
    }
    const commit = (commits.get(key)?.commits ?? []).find(candidate => candidate.sha === shown.sha)
    if (commit === undefined) {
      return null
    }
    const listed = (commit.files ?? []).find(file => file.path === request.path)
    if (listed === undefined) {
      return null
    }
    return listed.patch === null ? null : validateFileDiffPatch(listed.patch, request)
  }

  const pullRequestFileDiff = (pullRequest: PullRequestTarget, request: PullRequestFileDiffRequest) =>
    Effect.gen(function* () {
      fileDiffReads.push({ pullRequest, request })
      yield* viewer
      if (!isRepositoryFilePath(request.path) || (request.previousPath !== null && !isRepositoryFilePath(request.previousPath))) {
        return yield* new ForgeRequestFailed({
          host,
          message: 'In-memory forge file diff request refused: the path is not valid',
        })
      }

      const fromPage = pagePatchOf(pullRequest, request)
      if (fromPage !== null) {
        return fromPage
      }
      const shown = request.shownDiff
      const repository = repositoryOfTarget(pullRequest)
      let from: string | null | undefined
      let to: string
      if (shown._tag === 'OneCommit') {
        if (!/^[0-9a-f]{40,64}$/u.test(shown.sha)) {
          return { _tag: 'Unavailable', reason: 'revision' } as const
        }
        from = null
        to = shown.sha
      } else {
        if (shown.headSha === null || !/^[0-9a-f]{40,64}$/u.test(shown.headSha)) {
          return { _tag: 'Unavailable', reason: 'revision' } as const
        }
        const baseSha = baseShaOf.get(pullRequestTargetKey(pullRequest))
        if (baseSha === undefined) {
          return { _tag: 'Unavailable', reason: 'merge-base' } as const
        }
        const mergeBase = mergeBaseOf.get(JSON.stringify([repositoryKey(repository), baseSha, shown.headSha]))
        if (mergeBase === undefined || mergeBase === null) {
          return { _tag: 'Unavailable', reason: 'merge-base' } as const
        }
        from = mergeBase
        to = shown.headSha
      }
      const held = options.fileDiffs?.find(entry => repositoryKey(entry.repository) === repositoryKey(repository) && entry.from === from && entry.to === to)
      if (held === undefined) {
        return { _tag: 'Unavailable', reason: 'failed' } as const
      }
      const section = diffFileSectionBytes(new TextEncoder().encode(held.text), request)
      return section._tag === 'Found' ? validateFileDiffPatch(section.section, request) : ({ _tag: 'Unavailable', reason: section.reason } as const)
    })

  const reviewerCandidates = (pullRequest: PullRequestTarget, search: string) =>
    Effect.map(findDetail(pullRequest), detail => ({
      candidates: candidates.filter(
        candidate =>
          candidate.login !== detail.author?.login && `${candidate.login} ${candidate.name ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()),
      ),
      truncated: false,
    }))

  const writingCompletion = (pullRequest: PullRequestTarget, request: { readonly kind: CompletionKind; readonly search: string }) =>
    Effect.gen(function* () {
      const failure = options.failWritingCompletion?.(request)
      if (failure !== undefined) {
        return yield* failure
      }
      yield* findDetail(pullRequest)

      if (request.kind === 'mention') {
        const wanted = withoutGitHubSearchSyntax(request.search)
        const matches = (options.writingPeople ?? []).filter(candidate => matchesMention(candidate, wanted))
        const completion: WritingCompletion = {
          _tag: 'Mention',
          candidates: matches.slice(0, 8),
          truncated: matches.length > 8,
        }
        return completion
      }
      const safe = withoutGitHubSearchSyntax(request.search)
      const all = options.writingReferences ?? []
      const ranked =
        safe === ''
          ? [...all].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
          : all.filter(candidate => candidate.title.toLowerCase().includes(safe.trim().toLowerCase()))
      const exactNumber = referenceNumberFor(request.search)
      const exact = exactNumber === null ? undefined : all.find(candidate => candidate.number === exactNumber)
      const ordered = exact === undefined ? ranked : [exact, ...ranked.filter(candidate => candidate.number !== exact.number)]
      const completion: WritingCompletion = {
        _tag: 'Reference',
        candidates: ordered.slice(0, 8).map(({ number, title, state }) => ({ number, title, state })),
        truncated: ordered.length > 8,
      }
      return completion
    })

  const applyReviewWrite = Effect.fnUntraced(function* (detail: PullRequestDetail, write: PullRequestReviewWrite) {
    const activity = activityOf(detail)
    const refusal = pullRequestReviewWriteRefusal(write, { permissions: activity.permissions, forgeName, number: detail.number })
    if (refusal !== null) {
      return { _tag: 'NotPermitted', message: refusal } satisfies PullRequestActionResult
    }
    if (write._tag === 'SubmitReview' && write.expectedHeadSha !== detail.headSha) {
      return { _tag: 'HeadMoved', headSha: detail.headSha } satisfies PullRequestActionResult
    }
    if (write._tag === 'SetReviewerRequested') {
      const { reviewer, requested } = write
      if (!candidates.some(({ login, kind }) => login === reviewer.login && kind === reviewer.kind)) {
        return { _tag: 'Blocked', message: `In-memory forge: ${reviewer.login} may not review here` } satisfies PullRequestActionResult
      }
      candidates = candidates.map(candidate =>
        candidate.login === reviewer.login && candidate.kind === reviewer.kind ? { ...candidate, isRequested: requested } : candidate,
      )
      return done
    }
    const written = applyInMemoryReviewWrite(activity, write, {
      viewer: (yield* viewer).login,
      now: yield* DateTime.now,
      nextId: () => {
        writtenRemarks += 1
        return `written-${writtenRemarks}`
      },
    })

    activities.set(pullRequestTargetKey(pullRequestTargetOf(detail)), written.activity)
    return written.result
  })

  const runReviewWrite = (pullRequest: PullRequestTarget, write: PullRequestReviewWrite) =>
    Effect.suspend(() => {
      reviewWrites.push({ pullRequest, write })
      // oxlint-disable-next-line antislop/no-passthrough-variable -- scripted must snapshot nextReviewWriteAnswer before it is reset
      const scripted = nextReviewWriteAnswer
      nextReviewWriteAnswer = undefined
      if (scripted !== undefined) {
        return scripted._tag === 'ForgeSignInRequired' || scripted._tag === 'ForgeRequestFailed' ? Effect.fail(scripted) : Effect.succeed(scripted)
      }
      return Effect.flatMap(findDetail(pullRequest), detail => applyReviewWrite(detail, write))
    })

  const textEdits: Array<InMemoryTextEdit> = []
  let nextTextEditAnswer: PullRequestTextEditResult | ForgeError | undefined

  const applyTextEdit = (detail: PullRequestDetail, edit: PullRequestTextEdit): PullRequestTextEditResult => {
    if (!detail.viewerMayEdit) {
      return { _tag: 'NotPermitted', message: 'In-memory forge: the viewer may not edit this pull request' }
    }
    const key = pullRequestTargetKey(pullRequestTargetOf(detail))
    details.set(key, edit._tag === 'Title' ? { ...detail, title: edit.title } : { ...detail, body: edit.body })
    return done
  }

  const editPullRequestText = (pullRequest: PullRequestTarget, edit: PullRequestTextEdit) =>
    Effect.suspend(() => {
      textEdits.push({ pullRequest, edit })
      // oxlint-disable-next-line antislop/no-passthrough-variable -- scripted must snapshot nextTextEditAnswer before it is reset
      const scripted = nextTextEditAnswer
      nextTextEditAnswer = undefined
      if (scripted !== undefined) {
        return scripted._tag === 'ForgeSignInRequired' || scripted._tag === 'ForgeRequestFailed' ? Effect.fail(scripted) : Effect.succeed(scripted)
      }
      return Effect.map(findDetail(pullRequest), detail => applyTextEdit(detail, edit))
    })

  const strategy: ForgeStrategy = {
    host,
    sshOnlyHosts: (options.sshOnlyHosts ?? []).map(sshHost => ForgeHost.make(sshHost)),
    forgeName,
    capabilities: options.capabilities ?? { actions: ['merge', 'ready'], mergeMethods: ['squash'] },
    viewer,
    lookUpRepository,
    listPullRequests,
    pullRequestFilterOptions,
    pullRequestDetail,
    labelCandidates,
    changeLabels,
    pullRequestChecks,
    pullRequestFiles,
    pullRequestCommits,
    pullRequestTimeline,
    pullRequestCommitFiles,
    pullRequestViewedFiles,
    setPullRequestFileViewed,
    pullRequestForBranch,
    pullRequestTargetFromUrl,
    runAction,
    pullRequestActivity,
    reviewThreadComments,
    pullRequestReactors,
    pullRequestImage,
    pullRequestChangedImage,
    pullRequestFileText,
    pullRequestFileDiff,
    reviewerCandidates,
    writingCompletion,
    runReviewWrite,
    editPullRequestText,
  }
  return {
    strategy,
    searches: () => [...searches],
    filterOptionReads: () => [...filterOptionReads],
    detailReads: () => [...detailReads],
    checksReads: () => [...checksReads],
    filesReads: () => [...filesReads],
    commitsReads: () => [...commitsReads],
    timelineReads: () => [...timelineReads],
    commitFilesReads: () => [...commitFilesReads],
    changedImageReads: () => [...changedImageReads],
    fileTextReads: () => [...fileTextReads],
    fileDiffReads: () => [...fileDiffReads],
    viewedFilesReads: () => [...viewedFilesReads],
    branchLookups: () => [...branchLookups],
    updateDetail: detail => {
      details.set(pullRequestTargetKey(pullRequestTargetOf(detail)), detail)
    },
    updateChecks: (pullRequest, next) => {
      checks.set(pullRequestTargetKey(pullRequest), next)
    },
    actionRuns: () => [...actionRuns],
    answerNextAction: answer => {
      nextActionAnswer = answer
    },
    activityReads: () => [...activityReads],
    activityRequests: () => [...activityRequests],
    reactorReads: () => [...reactorReads],
    labelCandidateReads: () => [...labelCandidateReads],
    labelChangeRuns: () => [...labelChangeRuns],
    answerNextChangeLabels: answer => {
      nextChangeLabelsAnswer = answer
    },
    reviewWrites: () => [...reviewWrites],
    answerNextReviewWrite: answer => {
      nextReviewWriteAnswer = answer
    },
    textEdits: () => [...textEdits],
    answerNextTextEdit: answer => {
      nextTextEditAnswer = answer
    },
  }
}
