import { Duration, Effect, Match } from 'effect'
import { changedImagePlanOf, IMAGE_BYTE_LIMIT, imageSideOf, isGitLfsPointer } from '../../domain/pull-request-image.ts'
import type { ChangedImageSide, ChangedImageSidePlan, PullRequestChangedImage, PullRequestChangedImageRequest } from '../../domain/pull-request-image.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { ForgeError } from '../forge/forge-strategy.ts'
import { ForgeRequestFailed } from '../forge/forge-strategy.ts'
import type { CommitContentRead, GitHubCommitContentRequest } from './github-commit-content.ts'
import { imageMediaTypeOf } from './github-image-bytes.ts'

export const CHANGED_IMAGE_SIDE_TIME_LIMIT = Duration.seconds(30)

export interface GitHubChangedImageDependencies {
  readonly readBytes: (pullRequest: PullRequestTarget, request: GitHubCommitContentRequest) => Effect.Effect<CommitContentRead, ForgeError>
  readonly mergeBaseOf: (pullRequest: PullRequestTarget, headSha: string) => Effect.Effect<string | null, ForgeError>
}

export const makeGitHubChangedImageReader = (dependencies: GitHubChangedImageDependencies) => {
  const readContent = (pullRequest: PullRequestTarget, revision: string, path: string): Effect.Effect<ChangedImageSide, ForgeError> =>
    Effect.gen(function* () {
      const read = yield* dependencies.readBytes(pullRequest, { revision, path, maxBytes: IMAGE_BYTE_LIMIT })

      if (read._tag === 'Unavailable') {
        return { _tag: 'Unavailable', reason: read.reason } as const
      }
      const bytes = read.bytes
      if (isGitLfsPointer(bytes)) {
        return { _tag: 'Unavailable', reason: 'lfs' } as const
      }
      const mediaType = imageMediaTypeOf(bytes)
      if (mediaType === null) {
        return { _tag: 'Unavailable', reason: 'type' } as const
      }
      return imageSideOf(mediaType, bytes)
    })

  const sideOf = (pullRequest: PullRequestTarget, plan: ChangedImageSidePlan, path: string): Effect.Effect<ChangedImageSide, ForgeError> =>
    Match.valueTags(plan, {
      Absent: () => Effect.succeed<ChangedImageSide>({ _tag: 'Absent' }),
      NoRevision: () => Effect.succeed<ChangedImageSide>({ _tag: 'Unavailable', reason: 'revision' }),
      Commit: plan => readContent(pullRequest, plan.sha, path),
      MergeBase: plan =>
        Effect.gen(function* () {
          const mergeBase = yield* dependencies.mergeBaseOf(pullRequest, plan.headSha)
          if (mergeBase === null) {
            return { _tag: 'Unavailable', reason: 'merge-base' } as const
          }
          return yield* readContent(pullRequest, mergeBase, path)
        }),
    })

  const sideWithTimeLimit = (pullRequest: PullRequestTarget, plan: ChangedImageSidePlan, path: string): Effect.Effect<ChangedImageSide, ForgeError> =>
    sideOf(pullRequest, plan, path).pipe(
      Effect.timeoutOrElse({
        duration: CHANGED_IMAGE_SIDE_TIME_LIMIT,
        orElse: () => Effect.succeed({ _tag: 'Unavailable', reason: 'time' } as const),
      }),
    )

  return (pullRequest: PullRequestTarget, request: PullRequestChangedImageRequest): Effect.Effect<PullRequestChangedImage, ForgeError> =>
    Effect.gen(function* () {
      const plan = changedImagePlanOf(request)
      if (plan._tag === 'MalformedPathOrRevision') {
        return yield* new ForgeRequestFailed({
          host: pullRequest.host,
          message: 'GitHub changed image request refused: the path or revision is not valid',
        })
      }
      const [before, after] = yield* Effect.all(
        [sideWithTimeLimit(pullRequest, plan.before, plan.beforePath), sideWithTimeLimit(pullRequest, plan.after, plan.afterPath)],
        { concurrency: 2 },
      )

      return { before, after }
    })
}
