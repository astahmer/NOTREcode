import { Effect } from 'effect'
import { decodeFileText, FILE_TEXT_BYTE_LIMIT, fileTextRevisionOf } from '../../domain/pull-request-file-text.ts'
import type { FileTextUnavailableReason, PullRequestFileText, PullRequestFileTextRequest } from '../../domain/pull-request-file-text.ts'
import { isRepositoryFilePath } from '../../domain/pull-request-files.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ForgeRequestFailed } from '../forge/forge-strategy.ts'
import type { ForgeError } from '../forge/forge-strategy.ts'
import type { CommitContentRead, GitHubCommitContentRequest } from './github-commit-content.ts'

export interface GitHubFileTextDependencies {
  readonly readBytes: (pullRequest: PullRequestTarget, request: GitHubCommitContentRequest) => Effect.Effect<CommitContentRead, ForgeError>
}

const fileTextReasonOf = (reason: Extract<CommitContentRead, { readonly _tag: 'Unavailable' }>['reason']): FileTextUnavailableReason => {
  switch (reason) {
    case 'size':
      return 'too-large'
    case 'missing':
      return 'missing'
    case 'time':
      return 'time'
    default:
      return 'failed'
  }
}

export const makeGitHubFileTextReader = (dependencies: GitHubFileTextDependencies) => {
  return (pullRequest: PullRequestTarget, request: PullRequestFileTextRequest): Effect.Effect<PullRequestFileText, ForgeError> =>
    Effect.gen(function* () {
      const revision = fileTextRevisionOf(request.shownDiff)
      if (revision === null || !isRepositoryFilePath(request.path)) {
        return yield* new ForgeRequestFailed({
          host: pullRequest.host,
          message: 'GitHub file text request refused: the path or revision is not valid',
        })
      }
      const read = yield* dependencies.readBytes(pullRequest, {
        revision,
        path: request.path,
        maxBytes: FILE_TEXT_BYTE_LIMIT,
      })

      if (read._tag === 'Unavailable') {
        return { _tag: 'Unavailable', reason: fileTextReasonOf(read.reason) } as const
      }
      return decodeFileText(read.bytes)
    })
}
