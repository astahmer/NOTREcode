import { Effect, Schema } from 'effect'
import type { PullRequestCommit, PullRequestCommitFiles, PullRequestCommitFilesReadRequest, PullRequestCommits } from '../../domain/pull-request-commits.ts'
import { PULL_REQUEST_FILES_FIRST_PAGES, PULL_REQUEST_FILES_PAGE_LIMIT, withinPatchLimit } from '../../domain/pull-request-files.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { repositoryOfTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ForgeCommitNotFound, ForgePullRequestNotFound, ForgeRequestFailed } from '../forge/forge-strategy.ts'
import type { ForgeError } from '../forge/forge-strategy.ts'
import type { GitHubGraphqlResponse, GitHubGraphqlVariables, GitHubPortError, GitHubRestRequest, GitHubRestResponse } from './github-port.ts'
import { GitHubPullRequestFile, toPullRequestFile } from './github-pull-request-files.ts'

export const GITHUB_COMMITS_PAGE_SIZE = 100

const GITHUB_COMMITS_PAGE_LIMIT = 3

export const GITHUB_PULL_REQUEST_COMMITS_QUERY = `query PrCockpitPullRequestCommits($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      commits(last: ${GITHUB_COMMITS_PAGE_SIZE}, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          commit {
            oid
            messageHeadline
            committedDate
            author { name user { login } }
            parents(first: 1) { totalCount }
          }
        }
      }
    }
  }
}`

const GitHubPullRequestCommit = Schema.Struct({
  oid: Schema.String,
  messageHeadline: Schema.String,
  committedDate: Schema.DateTimeUtcFromString,
  author: Schema.NullOr(
    Schema.Struct({
      name: Schema.NullOr(Schema.String),
      user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
    }),
  ),
  parents: Schema.Struct({ totalCount: Schema.Int }),
})
type GitHubPullRequestCommit = typeof GitHubPullRequestCommit.Type

export const GitHubPullRequestCommitsPullRequest = Schema.Struct({
  headRefOid: Schema.String,
  commits: Schema.Struct({
    pageInfo: Schema.Struct({ hasPreviousPage: Schema.Boolean, startCursor: Schema.NullOr(Schema.String) }),
    nodes: Schema.Array(Schema.Struct({ commit: GitHubPullRequestCommit })),
  }),
})
export type GitHubPullRequestCommitsPullRequest = typeof GitHubPullRequestCommitsPullRequest.Type

const GitHubPullRequestCommitsData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(GitHubPullRequestCommitsPullRequest) })),
})
type GitHubPullRequestCommitsData = typeof GitHubPullRequestCommitsData.Type

export const GitHubCommitFilesAnswer = Schema.Struct({
  sha: Schema.String,
  parents: Schema.Array(Schema.Struct({ sha: Schema.String })),
  files: Schema.optionalKey(Schema.NullOr(Schema.Array(GitHubPullRequestFile))),
})
export type GitHubCommitFilesAnswer = typeof GitHubCommitFilesAnswer.Type

export interface GitHubPullRequestCommitsDependencies {
  readonly runReadQuery: (query: string, variables: GitHubGraphqlVariables) => Effect.Effect<GitHubGraphqlResponse, ForgeError>
  readonly rest: (request: GitHubRestRequest) => Effect.Effect<GitHubRestResponse, GitHubPortError>
  readonly missingPullRequest: (pullRequest: PullRequestTarget, response: GitHubGraphqlResponse) => ForgeError | ForgePullRequestNotFound
  readonly unreadableAnswer: (what: string, response: GitHubGraphqlResponse, reason: string) => ForgeRequestFailed
  readonly toForgeError: (error: GitHubPortError) => ForgeError
  readonly isGitHubTimeout: (error: GitHubPortError) => boolean
}

export const gitHubCommitFilesPath = (pullRequest: PullRequestTarget, sha: string, page: number): string =>
  `/repos/${pullRequest.repository}/commits/${sha}?per_page=${GITHUB_COMMITS_PAGE_SIZE}&page=${page}`

const toPullRequestCommit = (commit: GitHubPullRequestCommit): PullRequestCommit => ({
  sha: commit.oid,
  message: commit.messageHeadline,
  author: commit.author?.user?.login ?? commit.author?.name ?? null,
  committedAt: commit.committedDate,
  isMerge: commit.parents.totalCount > 1,
})

const toPullRequestCommitsPage = (pullRequest: GitHubPullRequestCommitsPullRequest) => {
  const { hasPreviousPage, startCursor } = pullRequest.commits.pageInfo
  return {
    headSha: pullRequest.headRefOid,
    commits: pullRequest.commits.nodes.map(node => toPullRequestCommit(node.commit)),
    hasPreviousPage,
    before: hasPreviousPage ? startCursor : null,
  }
}

export interface PullRequestCommitFilesPage {
  readonly sha: string
  readonly parentSha: string | null
  readonly isMerge: boolean
  readonly files: ReadonlyArray<PullRequestFile>
}

export const toPullRequestCommitFilesPage = (answer: GitHubCommitFilesAnswer, expectedSha: string): PullRequestCommitFilesPage | null => {
  if (answer.sha !== expectedSha) {
    return null
  }
  return {
    sha: answer.sha,
    parentSha: answer.parents[0]?.sha ?? null,
    isMerge: answer.parents.length > 1,
    files: (answer.files ?? []).map(toPullRequestFile),
  }
}

const decodePullRequestCommitsData = Schema.decodeUnknownEffect(GitHubPullRequestCommitsData)
const decodeCommitFilesAnswer = Schema.decodeUnknownEffect(GitHubCommitFilesAnswer)

const commitFilesError = (
  pullRequest: PullRequestTarget,
  sha: string,
  error: GitHubPortError,
  dependencies: GitHubPullRequestCommitsDependencies,
): ForgeError | ForgeCommitNotFound | ForgePullRequestNotFound => {
  if (error._tag === 'GitHubRequestFailed') {
    if (error.status === 404) {
      return new ForgePullRequestNotFound({
        pullRequest,
        message: `GitHub shows no pull request ${pullRequest.host}/${pullRequest.repository}#${pullRequest.number}`,
      })
    }
    if (error.status === 422 && error.refusal?.includes('No commit found for SHA') === true) {
      return new ForgeCommitNotFound({
        pullRequest,
        sha,
        message: `GitHub no longer shows commit ${sha} on ${pullRequest.host}/${pullRequest.repository}#${pullRequest.number}: ${error.refusal}`,
      })
    }
  }
  return dependencies.toForgeError(error)
}

const readCommitFilesAnswer = (
  pullRequest: PullRequestTarget,
  sha: string,
  page: number,
  dependencies: GitHubPullRequestCommitsDependencies,
): Effect.Effect<GitHubCommitFilesAnswer, ForgeError | ForgeCommitNotFound | ForgePullRequestNotFound> =>
  dependencies.rest({ method: 'GET', path: gitHubCommitFilesPath(pullRequest, sha, page) }).pipe(
    Effect.retry({ times: 1, while: dependencies.isGitHubTimeout }),
    Effect.mapError(error => commitFilesError(pullRequest, sha, error, dependencies)),
    Effect.flatMap(response =>
      decodeCommitFilesAnswer(response.body).pipe(
        Effect.mapError(error => new ForgeRequestFailed({ host: pullRequest.host, message: `GitHub commit files answer unreadable: ${error.message}` })),
      ),
    ),
  )

export const readPullRequestCommits = Effect.fn('pull request commits read')(function* (
  pullRequest: PullRequestTarget,
  dependencies: GitHubPullRequestCommitsDependencies,
): Effect.fn.Return<PullRequestCommits, ForgeError | ForgePullRequestNotFound> {
  const { owner, name } = repositoryOfTarget(pullRequest)
  const readAttempt = Effect.gen(function* () {
    const pages: Array<ReadonlyArray<PullRequestCommit>> = []
    let headSha: string | null = null
    let before: string | null = null
    let truncated = false
    for (let page = 0; page < GITHUB_COMMITS_PAGE_LIMIT; page += 1) {
      const response = yield* dependencies.runReadQuery(GITHUB_PULL_REQUEST_COMMITS_QUERY, {
        owner,
        name,
        number: pullRequest.number,
        before,
      })
      const data = yield* decodePullRequestCommitsData(response.data).pipe(
        Effect.mapError(error => dependencies.unreadableAnswer('pull request commits', response, error.message)),
      )
      const found = data.repository?.pullRequest ?? null
      if (found === null) {
        return yield* dependencies.missingPullRequest(pullRequest, response)
      }
      const read = toPullRequestCommitsPage(found)
      if (headSha === null) {
        headSha = read.headSha
      } else if (read.headSha !== headSha) {
        return { _tag: 'HeadMoved' as const }
      }
      pages.unshift(read.commits)
      before = read.before
      truncated = read.hasPreviousPage
      if (!read.hasPreviousPage || read.before === null) {
        break
      }
    }

    return { _tag: 'Read' as const, headSha: headSha ?? '', commits: pages.flat(), truncated }
  })
  const first = yield* readAttempt
  if (first._tag === 'Read') {
    return { headSha: first.headSha, commits: first.commits, truncated: first.truncated }
  }
  const second = yield* readAttempt
  if (second._tag === 'Read') {
    return { headSha: second.headSha, commits: second.commits, truncated: second.truncated }
  }
  return yield* new ForgeRequestFailed({
    host: pullRequest.host,
    message: `GitHub moved the head of pull request ${pullRequest.host}/${pullRequest.repository}#${pullRequest.number} while reading its commits`,
  })
})

export const readPullRequestCommitFiles = Effect.fn('pull request commit files read')(function* (
  pullRequest: PullRequestTarget,
  sha: string,
  dependencies: GitHubPullRequestCommitsDependencies,
  request: PullRequestCommitFilesReadRequest = {},
): Effect.fn.Return<PullRequestCommitFiles, ForgeError | ForgeCommitNotFound | ForgePullRequestNotFound> {
  const readPage = (page: number) =>
    Effect.gen(function* () {
      const answer = yield* readCommitFilesAnswer(pullRequest, sha, page, dependencies)
      const read = toPullRequestCommitFilesPage(answer, sha)
      if (read === null) {
        return yield* new ForgeRequestFailed({
          host: pullRequest.host,
          message: `GitHub commit files answer unreadable: answered ${answer.sha} instead of ${sha}`,
        })
      }

      return read
    })
  if (request.page !== undefined) {
    if (request.page < 1 || request.page > PULL_REQUEST_FILES_PAGE_LIMIT) {
      return yield* new ForgeRequestFailed({
        host: pullRequest.host,
        message: `GitHub commit files request refused: page ${request.page} is outside 1 to ${PULL_REQUEST_FILES_PAGE_LIMIT}`,
      })
    }
    const read = yield* readPage(request.page)
    return {
      sha,
      parentSha: read.parentSha,
      isMerge: read.isMerge,
      files: withinPatchLimit(read.files),
      truncated: read.files.length === GITHUB_COMMITS_PAGE_SIZE,
    }
  }
  const files: Array<PullRequestFile> = []
  let parentSha: string | null = null
  let isMerge = false
  let truncated = false
  for (let page = 1; page <= PULL_REQUEST_FILES_FIRST_PAGES; page += 1) {
    const read = yield* readPage(page)
    if (page === 1) {
      parentSha = read.parentSha
      isMerge = read.isMerge
    }
    files.push(...withinPatchLimit(read.files))
    truncated = read.files.length === GITHUB_COMMITS_PAGE_SIZE
    if (!truncated) {
      break
    }
  }

  return { sha, parentSha, isMerge, files, truncated }
})
