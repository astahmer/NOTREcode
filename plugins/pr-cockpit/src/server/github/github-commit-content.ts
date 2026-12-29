import { Effect } from 'effect'
import { repositoryKey } from '../../domain/forge-repository.ts'
import { repositoryOfTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { ForgeError } from '../forge/forge-strategy.ts'
import type { GitHubPortError, GitHubRawRequest, GitHubRawResponse } from './github-port.ts'

const MAX_CACHED_CONTENTS = 64
const MAX_CACHED_CONTENT_BYTES = 32 * 1024 * 1024

export const CommitContentUnavailableReason = ['missing', 'status', 'size', 'time', 'network', 'redirects'] as const
export type CommitContentUnavailableReason = (typeof CommitContentUnavailableReason)[number]

export type CommitContentRead =
  | { readonly _tag: 'Read'; readonly bytes: Uint8Array }
  | { readonly _tag: 'Unavailable'; readonly reason: CommitContentUnavailableReason }

export interface GitHubCommitContentRequest {
  readonly revision: string
  readonly path: string
  readonly maxBytes: number
}

export interface GitHubCommitContentDependencies {
  readonly raw: (request: GitHubRawRequest) => Effect.Effect<GitHubRawResponse, GitHubPortError>
  readonly toForgeError: (error: GitHubPortError) => ForgeError
}

const contentKeyOf = (repository: string, revision: string, path: string): string => JSON.stringify([repository, revision, path])

const rawFailureReason = (error: GitHubPortError): CommitContentUnavailableReason => {
  if (error._tag === 'GitHubAuthUnavailable') {
    return 'network'
  }
  if (error.kind === 'time') {
    return 'time'
  }
  if (error.kind === 'redirects') {
    return 'redirects'
  }
  if (error.kind === 'network') {
    return 'network'
  }
  if (error.status === 404) {
    return 'missing'
  }
  if (error.status !== null) {
    return 'status'
  }
  return 'network'
}

export const makeGitHubCommitContentReader = (dependencies: GitHubCommitContentDependencies) => {
  const contents = new Map<string, Uint8Array>()
  let cachedBytes = 0

  return (pullRequest: PullRequestTarget, request: GitHubCommitContentRequest): Effect.Effect<CommitContentRead, ForgeError> =>
    Effect.gen(function* () {
      const repository = repositoryOfTarget(pullRequest)
      const key = contentKeyOf(repositoryKey(repository), request.revision, request.path)
      const held = contents.get(key)
      if (held !== undefined) {
        contents.delete(key)
        contents.set(key, held)
        return held.byteLength > request.maxBytes ? ({ _tag: 'Unavailable', reason: 'size' } as const) : ({ _tag: 'Read', bytes: held } as const)
      }
      const encodedPath = request.path.split('/').map(encodeURIComponent).join('/')
      const read = yield* Effect.result(
        dependencies.raw({
          path: `/repos/${repository.owner}/${repository.name}/contents/${encodedPath}?ref=${encodeURIComponent(request.revision)}`,
          accept: 'application/vnd.github.raw+json',
          maxBytes: request.maxBytes,
        }),
      )
      if (read._tag === 'Failure') {
        if (read.failure._tag === 'GitHubAuthUnavailable') {
          return yield* dependencies.toForgeError(read.failure)
        }
        return { _tag: 'Unavailable', reason: rawFailureReason(read.failure) } as const
      }

      if (read.success.body._tag === 'OverLimit') {
        return { _tag: 'Unavailable', reason: 'size' } as const
      }
      const bytes = read.success.body.bytes
      if (bytes.byteLength > request.maxBytes) {
        return { _tag: 'Unavailable', reason: 'size' } as const
      }
      if (bytes.byteLength <= MAX_CACHED_CONTENT_BYTES) {
        const previous = contents.get(key)
        if (previous !== undefined) {
          cachedBytes -= previous.byteLength
          contents.delete(key)
        }
        contents.set(key, bytes)
        cachedBytes += bytes.byteLength
        while (contents.size > MAX_CACHED_CONTENTS || cachedBytes > MAX_CACHED_CONTENT_BYTES) {
          const oldest = contents.keys().next().value
          if (oldest === undefined) {
            break
          }
          const removed = contents.get(oldest)
          contents.delete(oldest)
          if (removed !== undefined) {
            cachedBytes -= removed.byteLength
          }
        }
      }
      return { _tag: 'Read', bytes } as const
    })
}
