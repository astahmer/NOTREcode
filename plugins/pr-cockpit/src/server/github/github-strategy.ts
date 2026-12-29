import { Cache, Clock, Duration, Effect, Exit, Match, Option, Schema } from 'effect'
import type { ForgeCapabilities } from '../../domain/forge-capabilities.ts'
import type { ForgeRateLimit } from '../../domain/forge-rate-limit.ts'
import { preferredBranchPullRequest } from '../../domain/branch-pull-request.ts'
import type { PullRequestAction, PullRequestActionResult } from '../../domain/pull-request-action.ts'
import { ForgeHost, repositorySlug } from '../../domain/forge-repository.ts'
import type { RepositoryRef } from '../../domain/forge-repository.ts'
import { makePullRequestChecks } from '../../domain/pull-request-checks.ts'
import type { PullRequestCheck } from '../../domain/pull-request-checks.ts'
import { PULL_REQUEST_FILES_FIRST_PAGES, PULL_REQUEST_FILES_PAGE_LIMIT, withinPatchLimit } from '../../domain/pull-request-files.ts'
import type { PullRequestFiles, PullRequestFilesReadRequest } from '../../domain/pull-request-files.ts'
import { mergePullRequestFilterOptions } from '../../domain/pull-request-filter-options.ts'
import type { PullRequestFilters } from '../../domain/pull-request-filters.ts'
import type { PullRequestImageRef, PullRequestImageText } from '../../domain/pull-request-image.ts'
import type { PullRequestFileTextRequest } from '../../domain/pull-request-file-text.ts'
import type { PullRequestFileDiffRequest } from '../../domain/pull-request-file-diff.ts'
import { pullRequestReviewWriteRefusal } from '../../domain/pull-request-review.ts'
import type { PullRequestReviewResult, PullRequestReviewWrite } from '../../domain/pull-request-review.ts'
import type { ChangeLabelsResult, LabelChangeRefusal } from '../../domain/pull-request-labels.ts'
import type { PullRequestFileViewedWrite, PullRequestViewedFilesReadRequest } from '../../domain/pull-request-viewed-files.ts'
import type { PullRequestCommitFilesReadRequest } from '../../domain/pull-request-commits.ts'
import type { PullRequestTextEdit, PullRequestTextEditResult } from '../../domain/pull-request-text-edit.ts'
import { pullRequestTargetKey, pullRequestTargetOf, repositoryOfTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestListEntry } from '../../domain/pull-request.ts'
import { gitHubReferenceSearchQuery } from '../../domain/writing-completion.ts'
import type { CompletionKind } from '../../domain/writing-completion.ts'
import { ForgePullRequestNotFound, ForgeRepositoryNotFound, ForgeRequestFailed, ForgeSignInRequired } from '../forge/forge-strategy.ts'
import type {
  BranchPullRequestAnswer,
  BranchPullRequestRequest,
  ForgeError,
  ForgeStrategy,
  PullRequestActivityCursors,
  PullRequestActivityRead,
  PullRequestActivityRequest,
  PullRequestFilterOptionsAnswer,
  PullRequestFilterOptionsRequest,
  PullRequestSearchEnd,
  PullRequestSearchPage,
  PullRequestSearchReadEnd,
  PullRequestSearchRequest,
  RepositoryLookup,
} from '../forge/forge-strategy.ts'
import { deleteGitHubHeadBranch } from './github-branch-deletion.ts'
import type { GitHubBranchDeletionContext } from './github-branch-deletion.ts'
import {
  GITHUB_BRANCH_PULL_REQUESTS_QUERY,
  gitHubPullRequestTargetFromUrl,
  GitHubBranchPullRequestsData,
  toBranchPullRequests,
} from './github-branch-pull-request.ts'
import { disableGitHubAutoMerge, enableGitHubAutoMerge } from './github-auto-merge.ts'
import type { GitHubAutoMergeContext } from './github-auto-merge.ts'
import {
  GITHUB_CLOSE_PULL_REQUEST_MUTATION,
  GITHUB_MARK_PULL_REQUEST_READY_MUTATION,
  GITHUB_MERGE_PULL_REQUEST_MUTATION,
  GITHUB_PULL_REQUEST_ACTION_TARGET_QUERY,
  GITHUB_REOPEN_PULL_REQUEST_MUTATION,
  GitHubActionTargetData,
  GitHubClosePullRequestData,
  gitHubActionRefusalOf,
  GitHubMarkReadyData,
  gitHubMergeMethods,
  GitHubMergeData,
  GitHubReopenPullRequestData,
  resultOfGitHubRefusal,
} from './github-pull-request-actions.ts'
import type { GitHubActionRefusal } from './github-pull-request-actions.ts'
import {
  GITHUB_ACTIVITY_PAGE_LIMIT,
  GITHUB_PULL_REQUEST_ACTIVITY_QUERY,
  GITHUB_REVIEW_THREAD_COMMENTS_QUERY,
  GITHUB_REVIEWER_CANDIDATES_QUERY,
  GitHubPullRequestActivityData,
  GitHubReviewerCandidatesData,
  gitHubReviewPermissionsOf,
  GitHubReviewTargetData,
  GitHubReviewThreadCommentsData,
  toPullRequestActivityPage,
  toReviewerCandidates,
  toReviewThreadCommentsPage,
} from './github-pull-request-activity.ts'
import type { GitHubActivityPart } from './github-pull-request-activity.ts'
import { GITHUB_PULL_REQUEST_CHECKS_QUERY, GitHubPullRequestChecksData, toPullRequestChecksPage } from './github-pull-request-checks.ts'
import {
  GITHUB_PULL_REQUEST_REACTORS_QUERY,
  GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY,
  GitHubPullRequestReactorsData,
  GitHubPullRequestRemarkReactorsData,
  toPullRequestReactors,
  toPullRequestRemarkReactors,
} from './github-pull-request-reactors.ts'
import { GITHUB_PULL_REQUEST_DETAIL_QUERY, GitHubPullRequestDetailData, toPullRequestDetail } from './github-pull-request-detail.ts'
import { gitHubRevertRefusalOf, revertGitHubPullRequest } from './github-pull-request-revert.ts'
import type { GitHubRevertContext } from './github-pull-request-revert.ts'
import {
  GITHUB_LABEL_CANDIDATES_QUERY,
  GitHubLabelCandidatesData,
  GitHubLabelLookupData,
  gitHubAddLabelsRequest,
  gitHubLabelLookupRequest,
  gitHubRemoveLabelRequest,
  labelLookupOf,
  toPullRequestLabelCandidates,
} from './github-pull-request-labels.ts'
import {
  GITHUB_FILTER_OPTIONS_REPOSITORY_LIMIT,
  GitHubAuthorOptionsData,
  gitHubFilterOptionsRequest,
  GitHubLabelOptionsData,
  toAuthorOptions,
  toLabelOptions,
} from './github-filter-options.ts'
import { readPullRequestCommitFiles, readPullRequestCommits } from './github-pull-request-commits.ts'
import { readPullRequestTimeline } from './github-pull-request-timeline.ts'
import type { GitHubPullRequestCommitsDependencies } from './github-pull-request-commits.ts'
import {
  GITHUB_FILES_PAGE_SIZE,
  gitHubPullRequestFilesPath,
  headShaOfFilesPage,
  GitHubPullRequestFilesPage,
  toPullRequestFile,
} from './github-pull-request-files.ts'
import type { DownloadGitHubImage } from './github-image-download.ts'
import { makeGitHubChangedImageReader } from './github-changed-image.ts'
import { makeGitHubCommitContentReader } from './github-commit-content.ts'
import { makeGitHubFileTextReader } from './github-file-text.ts'
import { makeGitHubFileDiffReader } from './github-file-diff.ts'
import { makeGitHubMergeBaseReader } from './github-merge-base.ts'
import {
  GITHUB_DESCRIPTION_HTML_QUERY,
  GITHUB_REMARK_HTML_QUERY,
  gitHubImageAddressOf,
  gitHubRenderedImagesOf,
  gitHubUnsentImageMarkdown,
  GitHubRenderedTextData,
  remarkHtmlOf,
} from './github-pull-request-images.ts'
import type { GitHubRenderedImage } from './github-pull-request-images.ts'
import { GITHUB_PULL_REQUEST_SEARCH_QUERY, GitHubPullRequestSearchData, toPullRequestListEntry } from './github-pull-request-mapping.ts'
import type { GitHubGraphqlError, GitHubGraphqlResponse, GitHubGraphqlVariables, GitHubPort, GitHubPortError } from './github-port.ts'
import {
  acceptedBy,
  GITHUB_REVIEW_SUBJECT_QUERY,
  GITHUB_REVIEW_TARGET_QUERY,
  gitHubReviewerRequestOf,
  gitHubReviewMutationOf,
  isHeldInPendingReview,
  reviewRefusalOf,
  subjectIdOf,
} from './github-review-mutations.ts'
import { batchRepositoriesForGitHubSearch, gitHubSearchCanMatch, gitHubSearchQueryFor } from './github-search-query.ts'
import { gitHubPullRequestTextEditRequest } from './github-text-edit.ts'
import { readGitHubViewedFiles, setGitHubFileViewed } from './github-viewed-files.ts'
import type { GitHubViewedFilesContext } from './github-viewed-files.ts'
import {
  GITHUB_MENTION_CANDIDATES_QUERY,
  GITHUB_WRITING_REFERENCE_NUMBER_QUERY,
  GITHUB_WRITING_REFERENCES_QUERY,
  GitHubWritingMentionsData,
  GitHubWritingReferenceNumberData,
  GitHubWritingReferencesData,
  referenceNumberFor,
  safeMentionSearch,
  toMentionCandidates,
  toReferenceCandidates,
  toReferenceNumberCandidates,
} from './github-writing-completion.ts'

const GITHUB_FORGE_NAME = 'GitHub'

const mergedBlocked = (pullRequest: PullRequestTarget): PullRequestActionResult => ({
  _tag: 'Blocked',
  message: `${pullRequest.repository}#${pullRequest.number} is already merged.`,
})

const gitHubCapabilities: ForgeCapabilities = {
  actions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'revert', 'delete-branch'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}

/**
 * Search results per page. GitHub serves up to 100, but a full page of pull requests with their labels, review requests
 * and check rollup took ~6 s on a busy repository (measured 2026-12-13), close to GitHub's 10 s GraphQL timeout (a 502).
 */
const GITHUB_SEARCH_PAGE_SIZE = 50

const isJsonAnswer = Schema.is(Schema.Json)

const noActivityCursors: PullRequestActivityCursors = { comments: null, reviews: null, threads: null }
const noActivitySeen = () => ({ comments: new Set<string>(), reviews: new Set<string>(), threads: new Set<string>() })
const noActivityTotals = () => ({ comments: 0, reviews: 0, threads: 0 })
const unseenById = <Item extends { readonly id: string }>(seen: Set<string>, items: ReadonlyArray<Item>): ReadonlyArray<Item> =>
  items.filter(item => {
    if (seen.has(item.id)) {
      return false
    }
    seen.add(item.id)
    return true
  })

// GitHub returns at most 1,000 search results, then reports no next page even when issueCount is higher.
const GITHUB_SEARCH_RESULT_LIMIT = 1000

const GITHUB_SSH_OVER_HTTPS_PORT_HOST = ForgeHost.make('ssh.github.com')

const searchEndOf = (entries: ReadonlyArray<PullRequestListEntry>, everything: boolean): Option.Option<PullRequestSearchEnd> => {
  if (everything) {
    return Option.some({ _tag: 'Everything' })
  }
  const last = entries.at(-1)
  return last === undefined ? Option.none() : Option.some({ _tag: 'UpdatedAt', updatedAt: last.updatedAt })
}

const isGitHubTimeout = (error: GitHubPortError): boolean =>
  error._tag === 'GitHubRequestFailed' && error.status !== null && error.status >= 502 && error.status <= 504

const GITHUB_FORK_PARENT_QUERY = `query PrCockpitForkParent($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { isFork parent { name owner { login } } }
}`

const GitHubForkParentData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({ isFork: Schema.Boolean, parent: Schema.NullOr(Schema.Struct({ name: Schema.String, owner: Schema.Struct({ login: Schema.String }) })) }),
  ),
})

const GitHubSearchCursor = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ repositories: Schema.Array(Schema.String), after: Schema.NullOr(Schema.String) })),
)

const GITHUB_CHECKS_PAGE_LIMIT = 10

/** Well under the 300 s GitHub signs an attachment's address for. */
const RENDERED_IMAGES_TIME_TO_LIVE = Duration.seconds(120)
const REREAD_FOR_MISSING_IMAGE_AFTER_MILLIS = 5000

const decodeSearchData = Schema.decodeUnknownEffect(GitHubPullRequestSearchData)
const decodeAuthorOptionsData = Schema.decodeUnknownEffect(GitHubAuthorOptionsData)
const decodeLabelOptionsData = Schema.decodeUnknownEffect(GitHubLabelOptionsData)
const decodeDetailData = Schema.decodeUnknownEffect(GitHubPullRequestDetailData)
const decodeLabelCandidatesData = Schema.decodeUnknownEffect(GitHubLabelCandidatesData)
const decodeLabelLookupData = Schema.decodeUnknownEffect(GitHubLabelLookupData)
const decodeChecksData = Schema.decodeUnknownEffect(GitHubPullRequestChecksData)
const decodeFilesPage = Schema.decodeUnknownEffect(GitHubPullRequestFilesPage)
const decodeForkParentData = Schema.decodeUnknownEffect(GitHubForkParentData)
const decodeBranchData = Schema.decodeUnknownEffect(GitHubBranchPullRequestsData)
const decodeActionTargetData = Schema.decodeUnknownEffect(GitHubActionTargetData)
const decodeMarkReadyData = Schema.decodeUnknownOption(GitHubMarkReadyData)
const decodeMergeData = Schema.decodeUnknownOption(GitHubMergeData)
const decodeClosePullRequestData = Schema.decodeUnknownOption(GitHubClosePullRequestData)
const decodeReopenPullRequestData = Schema.decodeUnknownOption(GitHubReopenPullRequestData)
const decodeActivityData = Schema.decodeUnknownEffect(GitHubPullRequestActivityData)
const decodeThreadCommentsData = Schema.decodeUnknownEffect(GitHubReviewThreadCommentsData)
const decodeReactorsData = Schema.decodeUnknownEffect(GitHubPullRequestReactorsData)
const decodeRemarkReactorsData = Schema.decodeUnknownEffect(GitHubPullRequestRemarkReactorsData)
const decodeReviewerCandidatesData = Schema.decodeUnknownEffect(GitHubReviewerCandidatesData)
const decodeWritingMentionsData = Schema.decodeUnknownEffect(GitHubWritingMentionsData)
const decodeWritingReferencesData = Schema.decodeUnknownEffect(GitHubWritingReferencesData)
const decodeWritingReferenceNumberData = Schema.decodeUnknownEffect(GitHubWritingReferenceNumberData)
const decodeReviewTargetData = Schema.decodeUnknownEffect(GitHubReviewTargetData)
const decodeRenderedTextData = Schema.decodeUnknownEffect(GitHubRenderedTextData)
const decodeSearchCursor = Schema.decodeEffect(GitHubSearchCursor)
const encodeSearchCursor = Schema.encodeEffect(GitHubSearchCursor)

interface PendingSearch {
  readonly repositories: ReadonlyArray<RepositoryRef>
  readonly after: string | null
}

type RenderedTextKey =
  | { readonly pullRequest: PullRequestTarget; readonly text: Exclude<PullRequestImageText, { readonly _tag: 'Unsent' }> }
  | { readonly pullRequest: PullRequestTarget; readonly text: Extract<PullRequestImageText, { readonly _tag: 'Unsent' }>; readonly address: string }

interface RenderedImages {
  readonly images: ReadonlyArray<GitHubRenderedImage>
  readonly readAtMillis: number
}

const unconfirmedMessage = (pullRequest: PullRequestTarget, lost: string, error: GitHubPortError) =>
  `GitHub did not confirm ${lost} ${pullRequest.repository}#${pullRequest.number}, which may have happened: ${error.message}. Read the pull request again before you retry.`

const labelFailureMessage = (error: GitHubPortError): string => (error._tag === 'GitHubRequestFailed' ? (error.refusal ?? error.message) : error.message)
const signInFailure = (error: GitHubPortError): boolean =>
  error._tag === 'GitHubAuthUnavailable' || (error._tag === 'GitHubRequestFailed' && error.status === 401)
const unknownRestFailure = (error: GitHubPortError): boolean =>
  error._tag === 'GitHubRequestFailed' && (error.status === null || error.status >= 500 || (error.status >= 200 && error.status < 300))

const noImageDownload: DownloadGitHubImage = () => Effect.succeed({ _tag: 'Refused', reason: 'network', status: null })

export const makeGitHubStrategy = Effect.fnUntraced(function* (port: GitHubPort, downloadImage: DownloadGitHubImage = noImageDownload) {
  const { host } = port

  const signInHint = `Run \`gh auth login --hostname ${host}\`.`
  const toForgeError = (error: GitHubPortError): ForgeError =>
    error._tag === 'GitHubAuthUnavailable'
      ? new ForgeSignInRequired({
          host,
          reason: error.reason,
          message: error.message,
          hint: error.reason === 'cli-missing' ? `Install the GitHub CLI (https://cli.github.com), then run \`gh auth login --hostname ${host}\`.` : signInHint,
        })
      : new ForgeRequestFailed({ host, message: error.message })

  const [viewerLogin] = yield* Effect.cachedInvalidateWithTTL(Effect.mapError(port.viewerLogin, toForgeError), exit =>
    Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero,
  )

  const lookUpRepositoryBySlug = Effect.fnUntraced(function* (slug: string): Effect.fn.Return<RepositoryLookup, ForgeError> {
    const [owner = '', name = ''] = slug.split('/')
    const response = yield* Effect.mapError(port.graphql(GITHUB_FORK_PARENT_QUERY, { owner, name }), toForgeError)
    const data = yield* decodeForkParentData(response.data).pipe(
      Effect.mapError(() => new ForgeRequestFailed({ host, message: `GitHub repository answer unreadable: ${response.errors[0]?.message ?? slug}` })),
    )
    if (data.repository === null) {
      const notFound = response.errors.find(error => error.type === 'NOT_FOUND')
      if (notFound === undefined) {
        return yield* new ForgeRequestFailed({ host, message: `GitHub repository answer unreadable: ${response.errors[0]?.message ?? slug}` })
      }
      return { _tag: 'NotVisible', message: `GitHub shows no repository ${host}/${slug}: ${notFound.message}` }
    }

    const { parent } = data.repository
    return {
      _tag: 'Visible',
      forkParent:
        data.repository.isFork && parent !== null
          ? Option.some<RepositoryRef>({ host, owner: parent.owner.login, name: parent.name })
          : Option.none<RepositoryRef>(),
    }
  })

  const repositoryLookups = yield* Cache.makeWith(lookUpRepositoryBySlug, {
    capacity: 1000,
    timeToLive: exit => (Exit.isFailure(exit) ? Duration.zero : exit.value._tag === 'Visible' ? Duration.hours(1) : Duration.minutes(5)),
  })

  const runSearch = Effect.fnUntraced(function* (search: PendingSearch, wanted: number, filters: PullRequestFilters, login: string) {
    const searchQuery = gitHubSearchQueryFor(search.repositories, filters, login)
    const context = { host, viewerLogin: login, searchedReviewRequests: filters.involvement === 'reviewing' }
    const entries: Array<PullRequestListEntry> = []
    const receivedTargets = new Set<string>()
    let after = search.after
    let droppedNull = false
    let rateLimit = Option.none<ForgeRateLimit>()
    for (;;) {
      const first = Math.min(GITHUB_SEARCH_PAGE_SIZE, wanted - entries.length)
      const response = yield* port
        .graphql(GITHUB_PULL_REQUEST_SEARCH_QUERY, { searchQuery, first, after })
        .pipe(Effect.retry({ times: 1, while: isGitHubTimeout }), Effect.mapError(toForgeError))
      rateLimit = Option.orElse(response.rateLimit, () => rateLimit)
      const data = yield* decodeSearchData(response.data).pipe(
        Effect.mapError(error => new ForgeRequestFailed({ host, message: `GitHub search answer unreadable: ${response.errors[0]?.message ?? error.message}` })),
      )
      const { issueCount } = data.search
      const nodes = data.search.nodes
      if (nodes.some(node => node === null)) {
        droppedNull = true
      }
      const received = nodes.flatMap(node => (node === null ? [] : [toPullRequestListEntry(node, context)]))
      entries.push(...received)
      for (const entry of received) {
        receivedTargets.add(pullRequestTargetKey(pullRequestTargetOf(entry)))
      }
      const { hasNextPage, endCursor } = data.search.pageInfo
      if (!hasNextPage || endCursor === null) {
        const everything =
          !hasNextPage && issueCount <= GITHUB_SEARCH_RESULT_LIMIT && !droppedNull && (search.after !== null || receivedTargets.size >= issueCount)
        return { entries, issueCount, next: Option.none<PendingSearch>(), rateLimit, end: searchEndOf(entries, everything) }
      }
      after = endCursor
      if (entries.length >= wanted) {
        return {
          entries,
          issueCount,
          next: Option.some<PendingSearch>({ repositories: search.repositories, after }),
          rateLimit,
          end: searchEndOf(entries, false),
        }
      }
    }
  })

  const pendingSearchesOf = Effect.fnUntraced(function* (request: PullRequestSearchRequest, login: string) {
    if (Option.isNone(request.after)) {
      return batchRepositoriesForGitHubSearch(request.repositories, request.filters, login).map((repositories): PendingSearch => ({
        repositories,
        after: null,
      }))
    }
    const cursor = yield* decodeSearchCursor(request.after.value).pipe(
      Effect.mapError(() => new ForgeRequestFailed({ host, message: 'GitHub page cursor unreadable: start the list again without a cursor' })),
    )

    return cursor.map((search): PendingSearch => ({
      repositories: search.repositories.map(slug => {
        const [owner = '', name = ''] = slug.split('/')
        return { host, owner, name }
      }),
      after: search.after,
    }))
  })

  const listPullRequests = Effect.fn('github strategy list pull requests')(function* (request: PullRequestSearchRequest) {
    const login = (yield* viewerLogin).trim()
    if (!gitHubSearchCanMatch(request.filters, login)) {
      const nothing: PullRequestSearchPage = {
        entries: [],
        totalCount: 0,
        cursor: Option.none(),
        rateLimit: Option.none(),
        readEnds: [{ repositories: request.repositories, end: { _tag: 'Everything' } }],
      }
      return nothing
    }
    const pending = [...(yield* pendingSearchesOf(request, login))]
    const entries: Array<PullRequestListEntry> = []
    const remaining: Array<PendingSearch> = []
    const readEnds: Array<PullRequestSearchReadEnd> = []
    let totalCount = 0
    let rateLimit = Option.none<ForgeRateLimit>()
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- searches run one at a time because each reads the remaining limit and records GitHub rate limits in order
    for (const search of pending) {
      if (entries.length >= request.limit) {
        remaining.push(search)
        continue
      }
      const result = yield* runSearch(search, request.limit - entries.length, request.filters, login)
      entries.push(...result.entries)
      totalCount += result.issueCount
      rateLimit = Option.orElse(result.rateLimit, () => rateLimit)
      remaining.push(...Option.toArray(result.next))
      if (Option.isSome(result.end)) {
        readEnds.push({ repositories: search.repositories, end: result.end.value })
      }
    }
    const cursor =
      remaining.length === 0
        ? Option.none<string>()
        : Option.some(
            yield* Effect.orDie(encodeSearchCursor(remaining.map(search => ({ repositories: search.repositories.map(repositorySlug), after: search.after })))),
          )

    const page: PullRequestSearchPage = { entries, totalCount, cursor, rateLimit, readEnds }
    return page
  })

  const runReadQuery = (query: string, variables: GitHubGraphqlVariables) =>
    port.graphql(query, variables).pipe(Effect.retry({ times: 1, while: isGitHubTimeout }), Effect.mapError(toForgeError))

  const unreadableAnswer = (what: string, response: GitHubGraphqlResponse, reason: string) =>
    new ForgeRequestFailed({ host, message: `GitHub ${what} answer unreadable: ${response.errors[0]?.message ?? reason}` })

  const pullRequestFilterOptions = Effect.fn('github strategy pull request filter options')(function* (request: PullRequestFilterOptionsRequest) {
    const asked = request.repositories.slice(0, GITHUB_FILTER_OPTIONS_REPOSITORY_LIMIT)
    const { query, variables } = gitHubFilterOptionsRequest(request.kind, asked, request.search)
    const response = yield* runReadQuery(query, variables)
    const reads = yield* (
      request.kind === 'authors'
        ? Effect.map(decodeAuthorOptionsData(response.data), toAuthorOptions)
        : Effect.map(decodeLabelOptionsData(response.data), toLabelOptions)
    ).pipe(Effect.mapError(error => unreadableAnswer(request.kind, response, error.message)))
    if (reads.length === 0) {
      return yield* unreadableAnswer(request.kind, response, 'no repository is shown')
    }

    const options = mergePullRequestFilterOptions(reads, request.limit)
    const answer: PullRequestFilterOptionsAnswer = {
      options: { ...options, truncated: options.truncated || asked.length < request.repositories.length },
      rateLimit: response.rateLimit,
    }
    return answer
  })

  const missingPullRequest = (pullRequest: PullRequestTarget, response: GitHubGraphqlResponse) => {
    const notFound = response.errors.find(error => error.type === 'NOT_FOUND')
    return notFound === undefined
      ? unreadableAnswer('pull request', response, `no pull request ${pullRequest.repository}#${pullRequest.number}`)
      : new ForgePullRequestNotFound({
          pullRequest,
          message: `GitHub shows no pull request ${host}/${pullRequest.repository}#${pullRequest.number}: ${notFound.message}`,
        })
  }

  const commitsDependencies: GitHubPullRequestCommitsDependencies = {
    runReadQuery,
    rest: request => port.rest(request),
    missingPullRequest,
    unreadableAnswer,
    toForgeError,
    isGitHubTimeout,
  }

  const pullRequestDetail = Effect.fn('github strategy pull request detail')(function* (pullRequest: PullRequestTarget) {
    const login = (yield* viewerLogin).trim()
    const { owner, name } = repositoryOfTarget(pullRequest)
    const response = yield* runReadQuery(GITHUB_PULL_REQUEST_DETAIL_QUERY, { owner, name, number: pullRequest.number })
    const data = yield* decodeDetailData(response.data).pipe(Effect.mapError(error => unreadableAnswer('pull request', response, error.message)))
    const repository = data.repository
    if (repository === null || repository.pullRequest === null) {
      return yield* missingPullRequest(pullRequest, response)
    }

    return toPullRequestDetail(repository, repository.pullRequest, { host, viewerLogin: login, searchedReviewRequests: false })
  })

  const labelCandidates = Effect.fn('github strategy label candidates')(function* (pullRequest: PullRequestTarget) {
    const { owner, name } = repositoryOfTarget(pullRequest)
    const response = yield* runReadQuery(GITHUB_LABEL_CANDIDATES_QUERY, { owner, name, number: pullRequest.number })
    const data = yield* decodeLabelCandidatesData(response.data).pipe(Effect.mapError(error => unreadableAnswer('labels', response, error.message)))
    const repository = data.repository
    if (repository === null || repository.pullRequest === null || repository.pullRequest === undefined) {
      return yield* missingPullRequest(pullRequest, response)
    }

    return toPullRequestLabelCandidates(repository)
  })

  const signInError = (error: GitHubPortError): ForgeError =>
    error._tag === 'GitHubAuthUnavailable'
      ? toForgeError(error)
      : new ForgeSignInRequired({ host, reason: 'signed-out', message: labelFailureMessage(error), hint: signInHint })

  const changeLabels = Effect.fn('github strategy change labels')(function* (
    pullRequest: PullRequestTarget,
    change: { readonly add: ReadonlyArray<string>; readonly remove: ReadonlyArray<string> },
  ) {
    const { owner, name: repositoryName } = repositoryOfTarget(pullRequest)
    const refused: Array<LabelChangeRefusal> = []
    let landed = false
    let missingPullRequestMessage: string | null = null
    if (change.add.length > 0) {
      const lookup = gitHubLabelLookupRequest(owner, repositoryName, change.add)
      const lookupResponse = yield* runReadQuery(lookup.query, lookup.variables)
      const lookupData = yield* decodeLabelLookupData(lookupResponse.data).pipe(
        Effect.mapError(error => unreadableAnswer('labels', lookupResponse, error.message)),
      )
      if (lookupData.repository === null) {
        return yield* missingPullRequest(pullRequest, lookupResponse)
      }
      if (lookupResponse.errors.length > 0) {
        return yield* unreadableAnswer('labels', lookupResponse, lookupResponse.errors[0]?.message ?? 'label lookup failed')
      }
      const { existing, missing } = labelLookupOf(lookupData.repository, change.add)
      for (const label of missing) {
        refused.push({ name: label, change: 'add', message: `this repository has no label named ${label}` })
      }
      if (existing.length > 0) {
        const sent = yield* Effect.result(port.rest(gitHubAddLabelsRequest(pullRequest, existing)))
        if (sent._tag === 'Success') {
          landed = true
        } else {
          const error = sent.failure
          if (signInFailure(error)) {
            return yield* signInError(error)
          }
          if (error._tag === 'GitHubRequestFailed' && error.status === 404) {
            missingPullRequestMessage = labelFailureMessage(error)
            for (const name of existing) {
              refused.push({ name, change: 'add', message: labelFailureMessage(error) })
            }
          } else if (unknownRestFailure(error)) {
            for (const name of existing) {
              refused.push({
                name,
                change: 'add',
                message: unconfirmedMessage(pullRequest, `putting ${name} on`, error),
                unknown: true,
              })
            }
          } else {
            const message = labelFailureMessage(error)
            for (const name of existing) {
              refused.push({ name, change: 'add', message })
            }
          }
        }
      }
    }
    let stoppedSignInMessage: string | null = null
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- label removals are sent one at a time because each answer decides the next and GitHub rate limits are tracked in order
    for (const name of change.remove) {
      if (stoppedSignInMessage !== null) {
        refused.push({ name, change: 'remove', message: stoppedSignInMessage })
        continue
      }
      const sent = yield* Effect.result(port.rest(gitHubRemoveLabelRequest(pullRequest, name)))
      if (sent._tag === 'Success') {
        landed = true
        continue
      }
      const error = sent.failure
      if (signInFailure(error)) {
        if (!landed && !refused.some(entry => entry.unknown === true)) {
          return yield* signInError(error)
        }
        stoppedSignInMessage = labelFailureMessage(error)
        refused.push({ name, change: 'remove', message: stoppedSignInMessage })
        continue
      }
      if (error._tag === 'GitHubRequestFailed' && error.status === 404) {
        continue
      }
      if (unknownRestFailure(error)) {
        refused.push({
          name,
          change: 'remove',
          message: unconfirmedMessage(pullRequest, `taking ${name} off`, error),
          unknown: true,
        })
        continue
      }
      refused.push({ name, change: 'remove', message: labelFailureMessage(error) })
    }
    if (missingPullRequestMessage !== null && !landed && !refused.some(entry => entry.unknown === true)) {
      return yield* new ForgePullRequestNotFound({
        pullRequest,
        message: `GitHub shows no pull request ${host}/${pullRequest.repository}#${pullRequest.number}: ${missingPullRequestMessage}`,
      })
    }

    return refused.length === 0 ? ({ _tag: 'Done' } satisfies ChangeLabelsResult) : ({ _tag: 'PartlyChanged', refused } satisfies ChangeLabelsResult)
  })

  const pullRequestChecks = Effect.fn('github strategy pull request checks')(function* (pullRequest: PullRequestTarget) {
    const { owner, name } = repositoryOfTarget(pullRequest)
    const checks: Array<PullRequestCheck> = []
    let headSha = ''
    let after: string | null = null
    for (let page = 0; page < GITHUB_CHECKS_PAGE_LIMIT; page += 1) {
      const response = yield* runReadQuery(GITHUB_PULL_REQUEST_CHECKS_QUERY, { owner, name, number: pullRequest.number, after })
      const data = yield* decodeChecksData(response.data).pipe(Effect.mapError(error => unreadableAnswer('checks', response, error.message)))
      const found = data.repository?.pullRequest ?? null
      if (found === null) {
        return yield* missingPullRequest(pullRequest, response)
      }
      const read = toPullRequestChecksPage(found)
      headSha = read.headSha
      checks.push(...read.checks)
      if (read.after === null) {
        break
      }
      after = read.after
    }

    return makePullRequestChecks(headSha, checks)
  })

  const readActionTarget = Effect.fnUntraced(function* (pullRequest: PullRequestTarget) {
    const { owner, name } = repositoryOfTarget(pullRequest)
    const response = yield* runReadQuery(GITHUB_PULL_REQUEST_ACTION_TARGET_QUERY, { owner, name, number: pullRequest.number })
    const data = yield* decodeActionTargetData(response.data).pipe(Effect.mapError(error => unreadableAnswer('pull request', response, error.message)))

    const found = data.repository?.pullRequest ?? null
    return found === null ? yield* missingPullRequest(pullRequest, response) : found
  })

  const readFilesPage = Effect.fnUntraced(function* (pullRequest: PullRequestTarget, page: number) {
    const response = yield* port.rest({ method: 'GET', path: gitHubPullRequestFilesPath(pullRequest, page) }).pipe(
      Effect.retry({ times: 1, while: isGitHubTimeout }),
      Effect.mapError(error =>
        error._tag === 'GitHubRequestFailed' && error.status === 404
          ? new ForgePullRequestNotFound({ pullRequest, message: `GitHub shows no pull request ${host}/${pullRequest.repository}#${pullRequest.number}` })
          : toForgeError(error),
      ),
    )
    return yield* decodeFilesPage(response.body).pipe(
      Effect.mapError(error => new ForgeRequestFailed({ host, message: `GitHub changed files answer unreadable: ${error.message}` })),
    )
  })

  const readFirstFilesPage = Effect.fnUntraced(function* (pullRequest: PullRequestTarget) {
    const files = yield* readFilesPage(pullRequest, 1)
    const headSha = headShaOfFilesPage(files)
    if (headSha !== null || files.length === 0) {
      return { files, headSha }
    }
    const { headRefOid } = yield* readActionTarget(pullRequest)
    const filesAgain = yield* readFilesPage(pullRequest, 1)

    return { files: filesAgain, headSha: headShaOfFilesPage(filesAgain) ?? headRefOid }
  })

  const readLaterFilesPage = Effect.fnUntraced(function* (pullRequest: PullRequestTarget, page: number, expectedHeadSha: string) {
    let raw = yield* readFilesPage(pullRequest, page)
    let head = headShaOfFilesPage(raw)
    if (head === null) {
      const { headRefOid } = yield* readActionTarget(pullRequest)
      if (raw.length === 0) {
        head = headRefOid
      } else {
        raw = yield* readFilesPage(pullRequest, page)
        head = headShaOfFilesPage(raw) ?? headRefOid
      }
    }

    if (head !== expectedHeadSha) {
      return { files: [], truncated: false, headSha: head } satisfies PullRequestFiles
    }
    return {
      files: withinPatchLimit(raw.map(toPullRequestFile)),
      truncated: raw.length === GITHUB_FILES_PAGE_SIZE,
      headSha: head,
    } satisfies PullRequestFiles
  })

  const pullRequestFiles = Effect.fn('github strategy pull request files')(function* (
    pullRequest: PullRequestTarget,
    request: PullRequestFilesReadRequest = {},
  ) {
    if (request.page !== undefined) {
      if (request.page < 1 || request.page > PULL_REQUEST_FILES_PAGE_LIMIT) {
        return yield* new ForgeRequestFailed({
          host,
          message: `GitHub changed files request refused: page ${request.page} is outside 1 to ${PULL_REQUEST_FILES_PAGE_LIMIT}`,
        })
      }
      if (request.expectedHeadSha === undefined) {
        return yield* new ForgeRequestFailed({ host, message: 'GitHub changed files request refused: expectedHeadSha is missing' })
      }
      return yield* readLaterFilesPage(pullRequest, request.page, request.expectedHeadSha)
    }
    const { files: firstPage, headSha } = yield* readFirstFilesPage(pullRequest)
    const pages: Array<typeof GitHubPullRequestFilesPage.Type> = [firstPage]
    let truncated = firstPage.length === GITHUB_FILES_PAGE_SIZE
    for (let page = 2; truncated && page <= PULL_REQUEST_FILES_FIRST_PAGES; page += 1) {
      const read = yield* readFilesPage(pullRequest, page)
      pages.push(read)
      truncated = read.length === GITHUB_FILES_PAGE_SIZE
    }

    const files = pages.flatMap(page => withinPatchLimit(page.map(toPullRequestFile)))
    const found: PullRequestFiles = { files, truncated, headSha }
    return found
  })

  const pullRequestCommits = Effect.fn('github strategy pull request commits')(function* (pullRequest: PullRequestTarget) {
    return yield* readPullRequestCommits(pullRequest, commitsDependencies)
  })

  const pullRequestTimeline = Effect.fn('github strategy pull request timeline')(function* (pullRequest: PullRequestTarget, before: string | null) {
    return yield* readPullRequestTimeline(pullRequest, before, { runReadQuery, missingPullRequest, unreadableAnswer })
  })

  const pullRequestCommitFiles = Effect.fn('github strategy pull request commit files')(function* (
    pullRequest: PullRequestTarget,
    sha: string,
    request?: PullRequestCommitFilesReadRequest,
  ) {
    return yield* readPullRequestCommitFiles(pullRequest, sha, commitsDependencies, request)
  })

  const pullRequestForBranch = Effect.fn('github strategy pull request for branch')(function* (request: BranchPullRequestRequest) {
    const login = (yield* viewerLogin).trim()
    const { owner, name } = request.repository
    const response = yield* runReadQuery(GITHUB_BRANCH_PULL_REQUESTS_QUERY, { owner, name, headRefName: request.headBranch })
    const data = yield* decodeBranchData(response.data).pipe(Effect.mapError(error => unreadableAnswer('branch pull requests', response, error.message)))
    if (data.repository === null) {
      const notFound = response.errors.find(error => error.type === 'NOT_FOUND')
      const slug = repositorySlug(request.repository)
      return yield* notFound === undefined
        ? unreadableAnswer('branch pull requests', response, `no repository ${slug}`)
        : new ForgeRepositoryNotFound({ repository: request.repository, message: `GitHub shows no repository ${host}/${slug}: ${notFound.message}` })
    }

    const candidates = toBranchPullRequests(data.repository.pullRequests.nodes, request.headRepository, {
      host,
      viewerLogin: login,
      searchedReviewRequests: false,
    })
    const answer: BranchPullRequestAnswer = { pullRequest: preferredBranchPullRequest(candidates), rateLimit: response.rateLimit }
    return answer
  })

  const sendMutationOutcome = Effect.fnUntraced(function* (
    pullRequest: PullRequestTarget,
    what: { readonly name: string; readonly lost: string },
    mutation: string,
    variables: GitHubGraphqlVariables,
    accepted: (data: typeof Schema.Json.Type) => boolean,
    refusalOf: (errors: ReadonlyArray<GitHubGraphqlError>) => GitHubActionRefusal | null = gitHubActionRefusalOf,
  ) {
    const sent = yield* Effect.result(port.graphql(mutation, variables))
    if (sent._tag === 'Failure') {
      const error = sent.failure
      if (unknownRestFailure(error)) {
        return { _tag: 'Unconfirmed', message: unconfirmedMessage(pullRequest, what.lost, error), words: error.message } as const
      }
      return yield* toForgeError(error)
    }

    const response = sent.success
    if (isJsonAnswer(response.data) && accepted(response.data)) {
      return { _tag: 'Accepted', data: response.data } as const
    }
    const refusal = refusalOf(response.errors)
    if (refusal === null) {
      const words = response.errors.map(error => error.message).join(' ')
      return {
        _tag: 'Unconfirmed',
        message: `GitHub ${what.name} answer unreadable: neither done nor refused`,
        ...(words === '' ? null : { words }),
      } as const
    }
    return refusal
  })

  const sendMutation = Effect.fnUntraced(function* (...sending: Parameters<typeof sendMutationOutcome>) {
    const outcome = yield* sendMutationOutcome(...sending)
    if (outcome._tag !== 'NotFound') {
      return outcome
    }
    const [pullRequest] = sending
    return yield* new ForgePullRequestNotFound({
      pullRequest,
      message: `GitHub shows no pull request ${host}/${pullRequest.repository}#${pullRequest.number}: ${outcome.message}`,
    })
  })

  const runMutation = Effect.fnUntraced(function* (...sending: Parameters<typeof sendMutation>) {
    const outcome = yield* sendMutation(...sending)

    return outcome._tag === 'Unconfirmed' ? yield* new ForgeRequestFailed({ host, message: outcome.message, unknown: true }) : outcome
  })

  const viewedFilesContext: GitHubViewedFilesContext = { runReadQuery, sendMutation, readActionTarget, unreadableAnswer, missingPullRequest }
  const branchDeletionContext: GitHubBranchDeletionContext = { runReadQuery, sendMutation: sendMutationOutcome, unreadableAnswer, missingPullRequest }

  const revertContext: GitHubRevertContext = {
    host,
    readActionTarget,
    sendMutation: (pullRequest, what, mutation, variables, accepted) => sendMutation(pullRequest, what, mutation, variables, accepted, gitHubRevertRefusalOf),
  }
  const autoMergeContext: GitHubAutoMergeContext = { readActionTarget, runMutation }

  const markReady = Effect.fnUntraced(function* (pullRequest: PullRequestTarget) {
    const found = yield* readActionTarget(pullRequest)
    if (!found.isDraft) {
      return { _tag: 'Done' } satisfies PullRequestActionResult
    }
    const outcome = yield* runMutation(
      pullRequest,
      { name: 'mark ready', lost: 'marking ready' },
      GITHUB_MARK_PULL_REQUEST_READY_MUTATION,
      { pullRequestId: found.id },
      data => Option.exists(decodeMarkReadyData(data), answer => answer.markPullRequestReadyForReview !== null),
    )

    return outcome._tag === 'Accepted' ? ({ _tag: 'Done' } satisfies PullRequestActionResult) : resultOfGitHubRefusal(outcome)
  })

  const merge = Effect.fnUntraced(function* (pullRequest: PullRequestTarget, action: Extract<PullRequestAction, { readonly _tag: 'merge' }>) {
    const found = yield* readActionTarget(pullRequest)
    if (found.headRefOid !== action.expectedHeadSha) {
      return { _tag: 'HeadMoved', headSha: found.headRefOid } satisfies PullRequestActionResult
    }
    if (found.state === 'MERGED') {
      return { _tag: 'Done' } satisfies PullRequestActionResult
    }
    if (found.state === 'CLOSED') {
      return {
        _tag: 'Blocked',
        message: `${pullRequest.repository}#${pullRequest.number} is closed: reopen it before merging.`,
      } satisfies PullRequestActionResult
    }
    const outcome = yield* runMutation(
      pullRequest,
      { name: 'merge', lost: 'the merge of' },
      GITHUB_MERGE_PULL_REQUEST_MUTATION,
      { pullRequestId: found.id, expectedHeadOid: action.expectedHeadSha, mergeMethod: gitHubMergeMethods[action.method] },
      data => Option.exists(decodeMergeData(data), answer => answer.mergePullRequest !== null),
    )
    if (outcome._tag === 'Accepted') {
      return { _tag: 'Done' } satisfies PullRequestActionResult
    }
    if (outcome._tag === 'Forbidden') {
      return resultOfGitHubRefusal(outcome)
    }
    // GitHub's reason for a moved head is only words.
    const after = yield* readActionTarget(pullRequest)

    return after.headRefOid === action.expectedHeadSha
      ? resultOfGitHubRefusal(outcome)
      : ({ _tag: 'HeadMoved', headSha: after.headRefOid } satisfies PullRequestActionResult)
  })

  const close = Effect.fnUntraced(function* (pullRequest: PullRequestTarget) {
    const found = yield* readActionTarget(pullRequest)
    if (found.state === 'CLOSED') {
      return { _tag: 'Done' } satisfies PullRequestActionResult
    }
    if (found.state === 'MERGED') {
      return mergedBlocked(pullRequest)
    }
    const outcome = yield* runMutation(pullRequest, { name: 'close', lost: 'closing' }, GITHUB_CLOSE_PULL_REQUEST_MUTATION, { pullRequestId: found.id }, data =>
      Option.exists(decodeClosePullRequestData(data), answer => answer.closePullRequest !== null),
    )

    return outcome._tag === 'Accepted' ? ({ _tag: 'Done' } satisfies PullRequestActionResult) : resultOfGitHubRefusal(outcome)
  })

  const reopen = Effect.fnUntraced(function* (pullRequest: PullRequestTarget) {
    const found = yield* readActionTarget(pullRequest)
    if (found.state === 'OPEN') {
      return { _tag: 'Done' } satisfies PullRequestActionResult
    }
    if (found.state === 'MERGED') {
      return mergedBlocked(pullRequest)
    }
    const outcome = yield* runMutation(
      pullRequest,
      { name: 'reopen', lost: 'reopening' },
      GITHUB_REOPEN_PULL_REQUEST_MUTATION,
      { pullRequestId: found.id },
      data => Option.exists(decodeReopenPullRequestData(data), answer => answer.reopenPullRequest !== null),
    )

    return outcome._tag === 'Accepted' ? ({ _tag: 'Done' } satisfies PullRequestActionResult) : resultOfGitHubRefusal(outcome)
  })

  const runAction = Effect.fn('github strategy run action')(function* (pullRequest: PullRequestTarget, action: PullRequestAction) {
    return yield* Match.valueTags(action, {
      merge: action => merge(pullRequest, action),
      close: () => close(pullRequest),
      reopen: () => reopen(pullRequest),
      ready: () => markReady(pullRequest),
      revert: () => revertGitHubPullRequest(revertContext, pullRequest),
      'delete-branch': action => deleteGitHubHeadBranch(branchDeletionContext, pullRequest, action),
      'enable-auto-merge': action => enableGitHubAutoMerge(autoMergeContext, pullRequest, action),
      'disable-auto-merge': () => disableGitHubAutoMerge(autoMergeContext, pullRequest),
    })
  })

  const pullRequestActivity = Effect.fn('github strategy pull request activity')(function* (
    pullRequest: PullRequestTarget,
    request: PullRequestActivityRequest = {},
  ) {
    const depth = request.depth ?? 1
    const { owner, name } = repositoryOfTarget(pullRequest)
    const from = request.from
    let activity: GitHubActivityPart | undefined = from?.activity
    let seen =
      from === undefined
        ? noActivitySeen()
        : {
            comments: new Set(from.activity.comments.map(({ id }) => id)),
            reviews: new Set(from.activity.reviews.map(({ id }) => id)),
            threads: new Set(from.activity.threads.map(({ id }) => id)),
          }
    let totals =
      from === undefined
        ? noActivityTotals()
        : { comments: from.activity.commentsTotalCount, reviews: from.activity.reviewsTotalCount, threads: from.activity.threadsTotalCount }
    let cursors: PullRequestActivityCursors = from?.cursors ?? noActivityCursors
    let pending =
      from === undefined
        ? { withComments: true, withReviews: true, withThreads: true }
        : { withComments: cursors.comments !== null, withReviews: cursors.reviews !== null, withThreads: cursors.threads !== null }
    let pagesRemaining = Math.max(0, (depth - (from?.depth ?? 0)) * GITHUB_ACTIVITY_PAGE_LIMIT)
    let pagesRead = 0
    let continued = from !== undefined
    let checkingHead = from !== undefined
    const resumeHead = from?.activity.headSha
    while (pagesRead < pagesRemaining && (pending.withComments || pending.withReviews || pending.withThreads)) {
      const response = yield* runReadQuery(GITHUB_PULL_REQUEST_ACTIVITY_QUERY, {
        owner,
        name,
        number: pullRequest.number,
        ...pending,
        commentsAfter: cursors.comments,
        reviewsAfter: cursors.reviews,
        threadsAfter: cursors.threads,
      })
      const data = yield* decodeActivityData(response.data).pipe(Effect.mapError(error => unreadableAnswer('discussion', response, error.message)))
      const repository = data.repository
      if (repository === null || repository.pullRequest === null) {
        return yield* missingPullRequest(pullRequest, response)
      }
      const read = toPullRequestActivityPage(repository, repository.pullRequest)
      if (checkingHead && read.activity.headSha !== resumeHead) {
        activity = undefined
        seen = noActivitySeen()
        totals = noActivityTotals()
        cursors = noActivityCursors
        pending = { withComments: true, withReviews: true, withThreads: true }
        pagesRemaining = depth * GITHUB_ACTIVITY_PAGE_LIMIT
        pagesRead = 0
        continued = false
        checkingHead = false
        continue
      }
      checkingHead = false
      const comments = unseenById(seen.comments, read.activity.comments)
      const reviews = unseenById(seen.reviews, read.activity.reviews)
      const threads = unseenById(seen.threads, read.activity.threads)
      activity = {
        ...read.activity,
        comments: [...(activity?.comments ?? []), ...comments],
        reviews: [...(activity?.reviews ?? []), ...reviews],
        threads: [...(activity?.threads ?? []), ...threads],
      }
      totals = {
        comments: Math.max(totals.comments, read.commentsTotalCount ?? 0, activity.comments.length),
        reviews: Math.max(totals.reviews, read.reviewsTotalCount ?? 0, activity.reviews.length),
        threads: Math.max(totals.threads, read.threadsTotalCount ?? 0, activity.threads.length),
      }
      cursors = { comments: read.commentsAfter, reviews: read.reviewsAfter, threads: read.threadsAfter }
      pending = { withComments: cursors.comments !== null, withReviews: cursors.reviews !== null, withThreads: cursors.threads !== null }
      pagesRead += 1
    }
    if (activity === undefined) {
      return yield* new ForgeRequestFailed({ host, message: 'GitHub discussion answer unreadable: no page read' })
    }

    const commentsTruncated = cursors.comments !== null
    const threadsTruncated = cursors.threads !== null
    const reviewsTruncated = cursors.reviews !== null
    const result: PullRequestActivityRead = {
      activity: {
        ...activity,
        truncated: commentsTruncated || threadsTruncated || reviewsTruncated,
        commentsTruncated,
        threadsTruncated,
        reviewsTruncated,
        commentsTotalCount: totals.comments,
        reviewsTotalCount: totals.reviews,
        threadsTotalCount: totals.threads,
      },
      cursors,
      continued,
    }
    return result
  })

  const reviewThreadComments = Effect.fn('github strategy review thread comments')(function* (
    pullRequest: PullRequestTarget,
    threadId: string,
    cursor: string,
  ) {
    const { owner, name } = repositoryOfTarget(pullRequest)
    const response = yield* runReadQuery(GITHUB_REVIEW_THREAD_COMMENTS_QUERY, { owner, name, number: pullRequest.number, threadId, after: cursor })
    const data = yield* decodeThreadCommentsData(response.data).pipe(Effect.mapError(error => unreadableAnswer('review thread', response, error.message)))
    if ((data.repository?.pullRequest ?? null) === null) {
      return yield* missingPullRequest(pullRequest, response)
    }

    return (
      toReviewThreadCommentsPage(data) ??
      (yield* new ForgeRequestFailed({ host, message: `GitHub shows no such review thread on ${pullRequest.repository}#${pullRequest.number}` }))
    )
  })

  const pullRequestReactors = Effect.fn('github strategy pull request reactors')(function* (pullRequest: PullRequestTarget, subjectId: string | null) {
    const login = (yield* viewerLogin).trim()
    const { owner, name } = repositoryOfTarget(pullRequest)
    const variables = { owner, name, number: pullRequest.number }
    if (subjectId === null) {
      const response = yield* runReadQuery(GITHUB_PULL_REQUEST_REACTORS_QUERY, variables)
      const data = yield* decodeReactorsData(response.data).pipe(Effect.mapError(error => unreadableAnswer('reactors', response, error.message)))
      if ((data.repository?.pullRequest ?? null) === null) {
        return yield* missingPullRequest(pullRequest, response)
      }
      const answer = toPullRequestReactors(data, login)
      if (answer === null) {
        return yield* new ForgeRequestFailed({ host, message: `GitHub shows no reactions for ${pullRequest.repository}#${pullRequest.number}` })
      }
      return answer
    }
    const response = yield* runReadQuery(GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY, { ...variables, subjectId })
    const data = yield* decodeRemarkReactorsData(response.data).pipe(Effect.mapError(error => unreadableAnswer('reactors', response, error.message)))
    if ((data.repository?.pullRequest ?? null) === null) {
      return yield* missingPullRequest(pullRequest, response)
    }
    const answer = toPullRequestRemarkReactors(data, login)
    if (answer === null) {
      return yield* new ForgeRequestFailed({ host, message: `GitHub shows no such reaction subject on ${pullRequest.repository}#${pullRequest.number}` })
    }

    return answer
  })

  const readRenderedImages = Effect.fn('github strategy rendered images read')(function* (key: RenderedTextKey) {
    if ('address' in key) {
      const html = yield* port
        .markdown({ text: gitHubUnsentImageMarkdown(key.address), mode: 'gfm', context: key.pullRequest.repository })
        .pipe(Effect.mapError(toForgeError))
      return { images: gitHubRenderedImagesOf(html), readAtMillis: yield* Clock.currentTimeMillis } satisfies RenderedImages
    }
    const { pullRequest, text } = key
    const { owner, name } = repositoryOfTarget(pullRequest)
    const variables = { owner, name, number: pullRequest.number }
    const response = yield* text._tag === 'Description'
      ? runReadQuery(GITHUB_DESCRIPTION_HTML_QUERY, variables)
      : runReadQuery(GITHUB_REMARK_HTML_QUERY, { ...variables, subjectId: text.id })
    const data = yield* decodeRenderedTextData(response.data).pipe(
      Effect.mapError(_mayHoldSignedAddress => unreadableAnswer('rendered text', response, 'not in its shape')),
    )
    const found = data.repository?.pullRequest ?? null
    if (found === null) {
      return yield* missingPullRequest(pullRequest, response)
    }
    const html = text._tag === 'Description' ? (found.bodyHTML ?? null) : remarkHtmlOf(data, found.id)
    const read: RenderedImages = { images: html === null ? [] : gitHubRenderedImagesOf(html), readAtMillis: yield* Clock.currentTimeMillis }

    return read
  })

  const renderedImages = yield* Cache.makeWith(readRenderedImages, {
    capacity: 200,
    timeToLive: exit => (Exit.isSuccess(exit) ? RENDERED_IMAGES_TIME_TO_LIVE : Duration.zero),
  })

  const readRenderedImagesAfter = (key: RenderedTextKey, outdated: RenderedImages) =>
    Effect.andThen(
      Cache.invalidateWhen(renderedImages, key, held => held === outdated),
      Cache.get(renderedImages, key),
    )

  const pullRequestImage = Effect.fn('github strategy pull request image')(function* (pullRequest: PullRequestTarget, image: PullRequestImageRef) {
    const key: RenderedTextKey = image.text._tag === 'Unsent' ? { pullRequest, text: image.text, address: image.address } : { pullRequest, text: image.text }
    let rendered = yield* Cache.get(renderedImages, key)
    let address = gitHubImageAddressOf(rendered.images, image.address)
    if (address === null && (yield* Clock.currentTimeMillis) - rendered.readAtMillis > REREAD_FOR_MISSING_IMAGE_AFTER_MILLIS) {
      rendered = yield* readRenderedImagesAfter(key, rendered)
      address = gitHubImageAddressOf(rendered.images, image.address)
    }
    if (address === null) {
      return { _tag: 'Unavailable', reason: 'missing' } as const
    }
    const download = yield* downloadImage(
      pullRequest,
      address,
      Effect.map(readRenderedImagesAfter(key, rendered), ({ images }) => gitHubImageAddressOf(images, image.address)),
    )

    return download._tag === 'Downloaded' ? ({ _tag: 'Found', image: download.image } as const) : ({ _tag: 'Unavailable', reason: download.reason } as const)
  })

  const readCommitContent = makeGitHubCommitContentReader({
    raw: request => port.raw(request),
    toForgeError,
  })
  const mergeBaseOf = makeGitHubMergeBaseReader({
    rest: request => port.rest(request),
    toForgeError,
  })
  const changedImageReader = makeGitHubChangedImageReader({
    readBytes: readCommitContent,
    mergeBaseOf,
  })
  const fileTextReader = makeGitHubFileTextReader({ readBytes: readCommitContent })
  const fileDiffReader = yield* makeGitHubFileDiffReader({
    rest: request => port.rest(request),
    raw: request => port.raw(request),
    mergeBaseOf,
    toForgeError,
  })

  const pullRequestChangedImage = Effect.fn('github strategy pull request changed image')(function* (
    pullRequest: PullRequestTarget,
    request: Parameters<typeof changedImageReader>[1],
  ) {
    return yield* changedImageReader(pullRequest, request)
  })

  const pullRequestFileText = Effect.fn('github strategy pull request file text')(function* (
    pullRequest: PullRequestTarget,
    request: PullRequestFileTextRequest,
  ) {
    return yield* fileTextReader(pullRequest, request)
  })

  const pullRequestFileDiff = Effect.fn('github strategy pull request file diff')(function* (
    pullRequest: PullRequestTarget,
    request: PullRequestFileDiffRequest,
  ) {
    return yield* fileDiffReader(pullRequest, request)
  })

  const reviewerCandidates = Effect.fn('github strategy reviewer candidates')(function* (pullRequest: PullRequestTarget, search: string) {
    const { owner, name } = repositoryOfTarget(pullRequest)
    const response = yield* runReadQuery(GITHUB_REVIEWER_CANDIDATES_QUERY, { owner, name, number: pullRequest.number, search })
    const data = yield* decodeReviewerCandidatesData(response.data).pipe(Effect.mapError(error => unreadableAnswer('reviewers', response, error.message)))
    const repository = data.repository
    if (repository === null || repository.pullRequest === null) {
      return yield* missingPullRequest(pullRequest, response)
    }

    return toReviewerCandidates(repository.assignableUsers, repository.pullRequest, search)
  })

  const writingCompletion = Effect.fn('github strategy writing completion')(function* (
    pullRequest: PullRequestTarget,
    request: { readonly kind: CompletionKind; readonly search: string },
  ) {
    const { owner, name } = repositoryOfTarget(pullRequest)
    if (request.kind === 'mention') {
      const response = yield* runReadQuery(GITHUB_MENTION_CANDIDATES_QUERY, {
        owner,
        name,
        number: pullRequest.number,
        search: safeMentionSearch(request.search),
      })
      const data = yield* decodeWritingMentionsData(response.data).pipe(Effect.mapError(error => unreadableAnswer('people', response, error.message)))
      const repository = data.repository
      if (repository === null || repository.pullRequest === null) {
        return yield* missingPullRequest(pullRequest, response)
      }
      return toMentionCandidates(repository.mentionableUsers)
    }
    const query = gitHubReferenceSearchQuery(pullRequest.repository, request.search)
    const exact = referenceNumberFor(request.search)
    if (exact !== null) {
      const response = yield* runReadQuery(GITHUB_WRITING_REFERENCE_NUMBER_QUERY, {
        owner,
        name,
        number: pullRequest.number,
        exact,
        query,
      })
      const data = yield* decodeWritingReferenceNumberData(response.data).pipe(
        Effect.mapError(error => unreadableAnswer('references', response, error.message)),
      )
      const repository = data.repository
      if (repository === null || repository.pullRequest === null) {
        return yield* missingPullRequest(pullRequest, response)
      }
      return toReferenceNumberCandidates(repository.issueOrPullRequest, data.search)
    }
    const response = yield* runReadQuery(GITHUB_WRITING_REFERENCES_QUERY, {
      owner,
      name,
      number: pullRequest.number,
      query,
    })
    const data = yield* decodeWritingReferencesData(response.data).pipe(Effect.mapError(error => unreadableAnswer('references', response, error.message)))
    const repository = data.repository
    if (repository === null || repository.pullRequest === null) {
      return yield* missingPullRequest(pullRequest, response)
    }

    return toReferenceCandidates(data.search)
  })

  const readReviewTarget = Effect.fnUntraced(function* (pullRequest: PullRequestTarget, subjectId: string | null) {
    const { owner, name } = repositoryOfTarget(pullRequest)
    const variables = { owner, name, number: pullRequest.number }
    const response = yield* subjectId === null
      ? runReadQuery(GITHUB_REVIEW_TARGET_QUERY, variables)
      : runReadQuery(GITHUB_REVIEW_SUBJECT_QUERY, { ...variables, subjectId })
    const data = yield* decodeReviewTargetData(response.data).pipe(Effect.mapError(error => unreadableAnswer('pull request', response, error.message)))
    const repository = data.repository
    if (repository === null || repository.pullRequest === null) {
      return yield* missingPullRequest(pullRequest, response)
    }

    const { id, headRefOid } = repository.pullRequest
    const node = data.node ?? null
    const subjectPullRequest = node?.ofComment ?? node?.ofThreadComment ?? node?.ofReview ?? node?.ofThread ?? null
    return {
      id,
      headSha: headRefOid,
      permissions: gitHubReviewPermissionsOf(repository, repository.pullRequest),
      holdsSubject: subjectId === null || subjectPullRequest?.id === id,
    }
  })

  const setReviewerRequested = (pullRequest: PullRequestTarget, write: Extract<PullRequestReviewWrite, { readonly _tag: 'SetReviewerRequested' }>) =>
    port.rest(gitHubReviewerRequestOf(pullRequest, write)).pipe(
      Effect.as<PullRequestActionResult>({ _tag: 'Done' }),
      Effect.catch((error): Effect.Effect<PullRequestActionResult, ForgeError> => {
        if (error._tag === 'GitHubAuthUnavailable') {
          return Effect.fail(toForgeError(error))
        }
        const message = error.refusal ?? error.message
        if (error.status === 403 || error.status === 404) {
          return Effect.succeed({ _tag: 'NotPermitted', message })
        }
        if (error.status === 422) {
          return Effect.succeed({ _tag: 'Blocked', message })
        }
        return Effect.fail(
          unknownRestFailure(error)
            ? new ForgeRequestFailed({ host, message: unconfirmedMessage(pullRequest, 'the reviewers of', error) })
            : toForgeError(error),
        )
      }),
    )

  const pullRequestViewedFiles = Effect.fn('github strategy pull request viewed files')(function* (
    pullRequest: PullRequestTarget,
    request?: PullRequestViewedFilesReadRequest,
  ) {
    return yield* readGitHubViewedFiles(pullRequest, viewedFilesContext, request)
  })

  const setPullRequestFileViewed = Effect.fn('github strategy set pull request file viewed')(function* (
    pullRequest: PullRequestTarget,
    write: PullRequestFileViewedWrite,
  ) {
    return yield* setGitHubFileViewed(pullRequest, write, viewedFilesContext)
  })

  const runReviewWrite = Effect.fn('github strategy run review write')(function* (pullRequest: PullRequestTarget, write: PullRequestReviewWrite) {
    const target = yield* readReviewTarget(pullRequest, subjectIdOf(write))
    const refusal = pullRequestReviewWriteRefusal(write, { permissions: target.permissions, forgeName: GITHUB_FORGE_NAME, number: pullRequest.number })
    if (refusal !== null) {
      return { _tag: 'NotPermitted', message: refusal } satisfies PullRequestReviewResult
    }
    if (write._tag === 'SubmitReview' && write.expectedHeadSha !== target.headSha) {
      return { _tag: 'HeadMoved', headSha: target.headSha } satisfies PullRequestReviewResult
    }
    if (!target.holdsSubject) {
      return {
        _tag: 'Blocked',
        message: `GitHub no longer shows this on ${pullRequest.repository}#${pullRequest.number}: it was deleted.`,
      } satisfies PullRequestReviewResult
    }
    if (write._tag === 'SetReviewerRequested') {
      return yield* setReviewerRequested(pullRequest, write)
    }
    const { mutation, variables, lost } = gitHubReviewMutationOf(write, target.id)
    const outcome = yield* sendMutation(pullRequest, { name: mutation.field, lost }, mutation.document, variables, acceptedBy(mutation))

    return Match.valueTags(outcome, {
      Accepted: outcome =>
        ({
          _tag: write._tag === 'Reply' && isHeldInPendingReview(outcome.data) ? 'HeldInPendingReview' : 'Done',
        }) satisfies PullRequestReviewResult,
      Unconfirmed: outcome => outcome,
      Forbidden: outcome => (write._tag === 'SubmitReview' ? reviewRefusalOf(outcome) : resultOfGitHubRefusal(outcome)),
      Refused: outcome => (write._tag === 'SubmitReview' ? reviewRefusalOf(outcome) : resultOfGitHubRefusal(outcome)),
    })
  })

  const editPullRequestText = Effect.fn('github strategy edit pull request text')(function* (pullRequest: PullRequestTarget, edit: PullRequestTextEdit) {
    // GitHub's PATCH has no "only if unchanged": a change between the service's fresh read and this write cannot be seen.
    return yield* port.rest(gitHubPullRequestTextEditRequest(pullRequest, edit)).pipe(
      Effect.as<PullRequestTextEditResult>({ _tag: 'Done' }),
      Effect.catch((error): Effect.Effect<PullRequestTextEditResult, ForgeError> => {
        if (error._tag === 'GitHubAuthUnavailable') {
          return Effect.fail(toForgeError(error))
        }
        const message = error.refusal ?? error.message
        if (error.status === 403 || error.status === 404) {
          return Effect.succeed({ _tag: 'NotPermitted', message })
        }
        if (error.status === 422) {
          return Effect.succeed({ _tag: 'Blocked', message })
        }
        return Effect.fail(
          unknownRestFailure(error) ? new ForgeRequestFailed({ host, message: unconfirmedMessage(pullRequest, 'the edit of', error) }) : toForgeError(error),
        )
      }),
    )
  })

  const strategy: ForgeStrategy = {
    host,
    sshOnlyHosts: host === 'github.com' ? [GITHUB_SSH_OVER_HTTPS_PORT_HOST] : [],
    forgeName: GITHUB_FORGE_NAME,
    capabilities: gitHubCapabilities,
    viewer: Effect.map(viewerLogin, login => ({ login })),
    lookUpRepository: repository => Cache.get(repositoryLookups, repositorySlug(repository)),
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
    pullRequestTargetFromUrl: url => gitHubPullRequestTargetFromUrl(host, url),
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
  return strategy
})
