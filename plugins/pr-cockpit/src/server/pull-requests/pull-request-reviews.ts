import { Context, Effect, Layer, Option } from 'effect'
import type { ReviewThreadCommentsInput, ReviewThreadCommentsOutput } from '../../contracts/pull-request-activity-contract.ts'
import type {
  PullRequestReviewOutput,
  ReviewerCandidatesInput,
  ReviewerCandidatesOutput,
  WritePullRequestReviewInput,
} from '../../contracts/pull-request-review-contracts.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import type { ThreadPullRequests } from '../thread-links/thread-pull-requests.ts'
import { pullRequestReadFailureOf, unsupportedHost } from './pull-request-details.ts'
import type { PullRequestDetails } from './pull-request-details.ts'
import type { PullRequestList } from './pull-request-list.ts'
import { makePullRequestWriteAnnouncement } from './pull-request-write-announcement.ts'
import { runPullRequestWrite } from './pull-request-write.ts'

export interface PullRequestReviewsShape {
  readonly write: (input: WritePullRequestReviewInput) => Effect.Effect<PullRequestReviewOutput>
  readonly threadComments: (input: ReviewThreadCommentsInput) => Effect.Effect<ReviewThreadCommentsOutput>
  readonly reviewerCandidates: (input: ReviewerCandidatesInput) => Effect.Effect<ReviewerCandidatesOutput>
}

export class PullRequestReviews extends Context.Service<PullRequestReviews, PullRequestReviewsShape>()('pr-cockpit/server/pull-requests/PullRequestReviews') {}

const makePullRequestReviews: Effect.Effect<PullRequestReviewsShape, never, ForgeRegistry | PullRequestDetails | PullRequestList | ThreadPullRequests> =
  Effect.gen(function* () {
    const registry = yield* ForgeRegistry
    const announceAttemptedWrite = yield* makePullRequestWriteAnnouncement

    const write = Effect.fn('pull request reviews write')(function* (input: WritePullRequestReviewInput) {
      return yield* runPullRequestWrite(
        Effect.gen(function* () {
          const { pullRequest } = input
          const strategy = registry.strategyFor(pullRequest.host)
          if (Option.isNone(strategy)) {
            return unsupportedHost(pullRequest.host)
          }
          const result = yield* Effect.result(strategy.value.runReviewWrite(pullRequest, input.write))
          yield* announceAttemptedWrite(pullRequest)

          const output: PullRequestReviewOutput = result._tag === 'Failure' ? pullRequestReadFailureOf(strategy.value, result.failure) : result.success
          return output
        }),
      )
    })

    const threadComments = Effect.fn('pull request reviews thread comments')(function* ({ pullRequest, threadId, cursor }: ReviewThreadCommentsInput) {
      const strategy = registry.strategyFor(pullRequest.host)
      if (Option.isNone(strategy)) {
        return unsupportedHost(pullRequest.host)
      }
      const read = yield* Effect.result(strategy.value.reviewThreadComments(pullRequest, threadId, cursor))

      const output: ReviewThreadCommentsOutput =
        read._tag === 'Failure' ? pullRequestReadFailureOf(strategy.value, read.failure) : { _tag: 'Found', page: read.success }
      return output
    })

    const reviewerCandidates = Effect.fn('pull request reviews reviewer candidates')(function* ({ pullRequest, query }: ReviewerCandidatesInput) {
      const strategy = registry.strategyFor(pullRequest.host)
      if (Option.isNone(strategy)) {
        return unsupportedHost(pullRequest.host)
      }
      const read = yield* Effect.result(strategy.value.reviewerCandidates(pullRequest, query))

      const output: ReviewerCandidatesOutput =
        read._tag === 'Failure' ? pullRequestReadFailureOf(strategy.value, read.failure) : { _tag: 'Found', reviewers: read.success }
      return output
    })

    return PullRequestReviews.of({ write, threadComments, reviewerCandidates })
  })

export const layerPullRequestReviews = Layer.effect(PullRequestReviews, makePullRequestReviews)
