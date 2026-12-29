import { Cache, Duration, Effect, Exit, Schema } from 'effect'
import { isFullCommitSha } from '../../domain/pull-request-image.ts'
import { diffFileSectionBytes, FILE_DIFF_RESPONSE_BYTE_LIMIT, validateFileDiffPatch } from '../../domain/pull-request-file-diff.ts'
import type { FileDiffUnavailableReason, PullRequestFileDiff, PullRequestFileDiffRequest } from '../../domain/pull-request-file-diff.ts'
import { isRepositoryFilePath, PULL_REQUEST_FILES_PAGE_LIMIT } from '../../domain/pull-request-files.ts'
import { repositoryOfTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ForgeRequestFailed } from '../forge/forge-strategy.ts'
import type { ForgeError } from '../forge/forge-strategy.ts'
import { GITHUB_FILES_PAGE_SIZE, gitHubPullRequestFilesPath, GitHubPullRequestFilesPage, headShaOfFilesPage } from './github-pull-request-files.ts'
import { GITHUB_COMMITS_PAGE_SIZE, GitHubCommitFilesAnswer, gitHubCommitFilesPath } from './github-pull-request-commits.ts'
import type { GitHubPortError, GitHubRawRequest, GitHubRawResponse, GitHubRestRequest, GitHubRestResponse } from './github-port.ts'

const FULL_DIFF_TIME_TO_LIVE = Duration.seconds(60)
const FULL_DIFF_CACHE_CAPACITY = 2

export interface GitHubFileDiffDependencies {
  readonly rest: (request: GitHubRestRequest) => Effect.Effect<GitHubRestResponse, GitHubPortError>
  readonly raw: (request: GitHubRawRequest) => Effect.Effect<GitHubRawResponse, GitHubPortError>
  readonly mergeBaseOf: (pullRequest: PullRequestTarget, headSha: string) => Effect.Effect<string | null, ForgeError>
  readonly toForgeError: (error: GitHubPortError) => ForgeError
}

const decodeFilesPage = Schema.decodeUnknownEffect(GitHubPullRequestFilesPage)
const decodeCommitFiles = Schema.decodeUnknownEffect(GitHubCommitFilesAnswer)

const isTimeout = (error: GitHubPortError): boolean =>
  error._tag === 'GitHubRequestFailed' && error.status !== null && error.status >= 502 && error.status <= 504

const rawUnavailableReason = (error: Extract<GitHubPortError, { readonly _tag: 'GitHubRequestFailed' }>): FileDiffUnavailableReason => {
  if (error.status === 406) {
    return 'no-diff'
  }
  if (error.kind === 'time') {
    return 'time'
  }
  if (error.status === 404 || error.status === 422) {
    return 'missing'
  }
  return 'failed'
}

type FullDiffRead = { readonly _tag: 'Found'; readonly bytes: Uint8Array } | { readonly _tag: 'Unavailable'; readonly reason: FileDiffUnavailableReason }

const restPage = <A>(
  dependencies: GitHubFileDiffDependencies,
  pullRequest: PullRequestTarget,
  path: string,
  decode: (body: typeof Schema.Json.Type) => Effect.Effect<A, { readonly message: string }>,
  what: string,
): Effect.Effect<A, ForgeError> =>
  dependencies.rest({ method: 'GET', path }).pipe(
    Effect.retry({ times: 1, while: isTimeout }),
    Effect.mapError(dependencies.toForgeError),
    Effect.flatMap(response =>
      decode(response.body).pipe(
        Effect.mapError(error => new ForgeRequestFailed({ host: pullRequest.host, message: `GitHub ${what} answer unreadable: ${error.message}` })),
      ),
    ),
  )

const readPagePatch = Effect.fn('page patch read')(function* (
  dependencies: GitHubFileDiffDependencies,
  pullRequest: PullRequestTarget,
  request: PullRequestFileDiffRequest,
): Effect.fn.Return<PullRequestFileDiff | null, ForgeError> {
  const shown = request.shownDiff
  if (shown._tag === 'AllChanges') {
    if (shown.headSha === null || !isFullCommitSha(shown.headSha)) {
      return null
    }
    let headKnown = false
    let foundPatch: string | null | undefined = undefined
    for (let page = 1; page <= PULL_REQUEST_FILES_PAGE_LIMIT; page += 1) {
      const files = yield* restPage(dependencies, pullRequest, gitHubPullRequestFilesPath(pullRequest, page), decodeFilesPage, 'changed files')
      const pageHead = headShaOfFilesPage(files)
      if (pageHead !== null) {
        if (pageHead !== shown.headSha) {
          return null
        }
        headKnown = true
      }
      if (foundPatch === undefined) {
        const listed = files.find(file => file.filename === request.path)
        if (listed !== undefined) {
          if (listed.patch === undefined) {
            return null
          }
          foundPatch = listed.patch
        }
      }
      if (foundPatch !== undefined) {
        if (headKnown) {
          return validateFileDiffPatch(foundPatch, request)
        }
        if (files.length < GITHUB_FILES_PAGE_SIZE) {
          return null
        }
        continue
      }
      if (files.length < GITHUB_FILES_PAGE_SIZE) {
        return null
      }
    }
    return null
  }
  if (!isFullCommitSha(shown.sha)) {
    return null
  }
  for (let page = 1; page <= PULL_REQUEST_FILES_PAGE_LIMIT; page += 1) {
    const answer = yield* restPage(dependencies, pullRequest, gitHubCommitFilesPath(pullRequest, shown.sha, page), decodeCommitFiles, 'commit files')
    if (answer.sha !== shown.sha) {
      return null
    }
    const files = answer.files ?? []
    const listed = files.find(file => file.filename === request.path)
    if (listed !== undefined) {
      return listed.patch === undefined ? null : validateFileDiffPatch(listed.patch, request)
    }
    if (files.length < GITHUB_COMMITS_PAGE_SIZE) {
      return null
    }
  }

  return null
})

const readFullDiff = Effect.fn('full diff read')(function* (
  dependencies: GitHubFileDiffDependencies,
  path: string,
): Effect.fn.Return<FullDiffRead, ForgeError> {
  const read = yield* Effect.result(
    dependencies.raw({
      path,
      accept: 'application/vnd.github.diff',
      maxBytes: FILE_DIFF_RESPONSE_BYTE_LIMIT,
    }),
  )
  if (read._tag === 'Failure') {
    if (read.failure._tag === 'GitHubAuthUnavailable') {
      return yield* dependencies.toForgeError(read.failure)
    }
    return { _tag: 'Unavailable', reason: rawUnavailableReason(read.failure) } as const
  }
  const body = read.success.body
  if (body._tag === 'OverLimit') {
    return { _tag: 'Unavailable', reason: 'too-large' } as const
  }

  return { _tag: 'Found', bytes: body.bytes } as const
})

const fullDiffPathOf = Effect.fn('full diff path read')(function* (
  dependencies: GitHubFileDiffDependencies,
  pullRequest: PullRequestTarget,
  request: PullRequestFileDiffRequest,
): Effect.fn.Return<string | { readonly _tag: 'Unavailable'; readonly reason: FileDiffUnavailableReason }, ForgeError> {
  const shown = request.shownDiff
  const { owner, name } = repositoryOfTarget(pullRequest)
  if (shown._tag === 'OneCommit') {
    return isFullCommitSha(shown.sha) ? `/repos/${owner}/${name}/commits/${shown.sha}` : { _tag: 'Unavailable', reason: 'revision' }
  }
  if (shown.headSha === null || !isFullCommitSha(shown.headSha)) {
    return { _tag: 'Unavailable', reason: 'revision' }
  }
  const mergeBase = yield* dependencies.mergeBaseOf(pullRequest, shown.headSha)

  return mergeBase === null ? { _tag: 'Unavailable', reason: 'merge-base' } : `/repos/${owner}/${name}/compare/${mergeBase}...${shown.headSha}`
})

export const makeGitHubFileDiffReader = Effect.fnUntraced(function* (dependencies: GitHubFileDiffDependencies) {
  const fullDiffs = yield* Cache.makeWith((path: string) => readFullDiff(dependencies, path), {
    capacity: FULL_DIFF_CACHE_CAPACITY,
    timeToLive: exit => (Exit.isSuccess(exit) && exit.value._tag === 'Found' ? FULL_DIFF_TIME_TO_LIVE : Duration.zero),
  })

  return (pullRequest: PullRequestTarget, request: PullRequestFileDiffRequest): Effect.Effect<PullRequestFileDiff, ForgeError> =>
    Effect.gen(function* () {
      if (!isRepositoryFilePath(request.path) || (request.previousPath !== null && !isRepositoryFilePath(request.previousPath))) {
        return yield* new ForgeRequestFailed({
          host: pullRequest.host,
          message: 'GitHub file diff request refused: the path is not valid',
        })
      }
      const fromPage = yield* readPagePatch(dependencies, pullRequest, request)
      if (fromPage !== null) {
        return fromPage
      }
      const path = yield* fullDiffPathOf(dependencies, pullRequest, request)
      if (typeof path !== 'string') {
        return path
      }
      const full = yield* Cache.get(fullDiffs, path)
      if (full._tag === 'Unavailable') {
        return full
      }
      const section = diffFileSectionBytes(full.bytes, request)
      if (section._tag === 'Unavailable') {
        return section
      }

      return validateFileDiffPatch(section.section, request)
    })
})
