import { Effect, Option, Schema } from 'effect'
import { repositoryKey } from '../../domain/forge-repository.ts'
import { isFullCommitSha } from '../../domain/pull-request-image.ts'
import { repositoryOfTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { ForgeError } from '../forge/forge-strategy.ts'
import type { GitHubPortError, GitHubRestRequest, GitHubRestResponse } from './github-port.ts'

const MAX_CACHED_MERGE_BASES = 256

const GitHubPullRequestBaseAnswer = Schema.Struct({ base: Schema.Struct({ sha: Schema.String }) })
const GitHubCompareAnswer = Schema.Struct({ merge_base_commit: Schema.Struct({ sha: Schema.String }) })
const decodeBaseAnswer = Schema.decodeUnknownOption(GitHubPullRequestBaseAnswer)
const decodeCompareAnswer = Schema.decodeUnknownOption(GitHubCompareAnswer)

export interface GitHubMergeBaseDependencies {
  readonly rest: (request: GitHubRestRequest) => Effect.Effect<GitHubRestResponse, GitHubPortError>
  readonly toForgeError: (error: GitHubPortError) => ForgeError
}

export const makeGitHubMergeBaseReader = (dependencies: GitHubMergeBaseDependencies) => {
  const mergeBases = new Map<string, string>()

  const readBaseSha = (pullRequest: PullRequestTarget): Effect.Effect<string | null, ForgeError> =>
    Effect.gen(function* () {
      const { owner, name } = repositoryOfTarget(pullRequest)
      const read = yield* Effect.result(dependencies.rest({ method: 'GET', path: `/repos/${owner}/${name}/pulls/${pullRequest.number}` }))
      if (read._tag === 'Failure') {
        if (read.failure._tag === 'GitHubAuthUnavailable') {
          return yield* dependencies.toForgeError(read.failure)
        }
        return null
      }

      const sha = Option.getOrNull(Option.map(decodeBaseAnswer(read.success.body), answer => answer.base.sha))
      return sha !== null && isFullCommitSha(sha) ? sha : null
    })

  const readMergeBase = (pullRequest: PullRequestTarget, baseSha: string, headSha: string): Effect.Effect<string | null, ForgeError> =>
    Effect.gen(function* () {
      const repository = repositoryOfTarget(pullRequest)
      const key = JSON.stringify([repositoryKey(repository), baseSha, headSha])
      const held = mergeBases.get(key)
      if (held !== undefined) {
        mergeBases.delete(key)
        mergeBases.set(key, held)
        return held
      }
      const { owner, name } = repository
      const read = yield* Effect.result(
        dependencies.rest({
          method: 'GET',
          path: `/repos/${owner}/${name}/compare/${baseSha}...${headSha}?per_page=1&page=2`,
        }),
      )
      if (read._tag === 'Failure') {
        if (read.failure._tag === 'GitHubAuthUnavailable') {
          return yield* dependencies.toForgeError(read.failure)
        }
        return null
      }

      const mergeBase = Option.getOrNull(Option.map(decodeCompareAnswer(read.success.body), answer => answer.merge_base_commit.sha))
      if (mergeBase === null || !isFullCommitSha(mergeBase)) {
        return null
      }
      mergeBases.set(key, mergeBase)
      while (mergeBases.size > MAX_CACHED_MERGE_BASES) {
        const oldest = mergeBases.keys().next().value
        if (oldest === undefined) {
          break
        }
        mergeBases.delete(oldest)
      }
      return mergeBase
    })

  return (pullRequest: PullRequestTarget, headSha: string): Effect.Effect<string | null, ForgeError> =>
    Effect.gen(function* () {
      const baseSha = yield* readBaseSha(pullRequest)
      if (baseSha === null) {
        return null
      }
      return yield* readMergeBase(pullRequest, baseSha, headSha)
    })
}
