import { Context, Effect, Layer, Option } from 'effect'
import type { ChangeLabelsInput, ChangeLabelsOutput, LabelCandidatesInput, LabelCandidatesOutput } from '../../contracts/pull-request-label-contracts.ts'
import { pullRequestLabelsChangeRefusal } from '../../domain/pull-request-labels.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import type { ThreadPullRequests } from '../thread-links/thread-pull-requests.ts'
import { PullRequestDetails, pullRequestReadFailureOf, unsupportedHost } from './pull-request-details.ts'
import type { PullRequestList } from './pull-request-list.ts'
import { makePullRequestWriteAnnouncement } from './pull-request-write-announcement.ts'
import { runPullRequestWrite } from './pull-request-write.ts'

export interface PullRequestLabelsShape {
  readonly labelCandidates: (input: LabelCandidatesInput) => Effect.Effect<LabelCandidatesOutput>
  readonly changeLabels: (input: ChangeLabelsInput) => Effect.Effect<ChangeLabelsOutput>
}

export class PullRequestLabels extends Context.Service<PullRequestLabels, PullRequestLabelsShape>()('pr-cockpit/server/pull-requests/PullRequestLabels') {}

const makePullRequestLabels: Effect.Effect<PullRequestLabelsShape, never, ForgeRegistry | PullRequestDetails | PullRequestList | ThreadPullRequests> =
  Effect.gen(function* () {
    const registry = yield* ForgeRegistry
    const details = yield* PullRequestDetails
    const announceAttemptedWrite = yield* makePullRequestWriteAnnouncement

    const labelCandidates = Effect.fn('pull request labels label candidates')(function* ({ pullRequest }: LabelCandidatesInput) {
      const strategy = registry.strategyFor(pullRequest.host)
      if (Option.isNone(strategy)) {
        return unsupportedHost(pullRequest.host)
      }
      const read = yield* Effect.result(strategy.value.labelCandidates(pullRequest))

      if (read._tag === 'Failure') {
        return pullRequestReadFailureOf(strategy.value, read.failure)
      }
      const output: LabelCandidatesOutput = { _tag: 'Found', labels: read.success.labels, hasMore: read.success.hasMore }
      return output
    })

    const changeLabels = Effect.fn('pull request labels change labels')(function* ({ pullRequest, add, remove }: ChangeLabelsInput) {
      return yield* runPullRequestWrite(
        Effect.gen(function* () {
          const strategy = registry.strategyFor(pullRequest.host)
          if (Option.isNone(strategy)) {
            return unsupportedHost(pullRequest.host)
          }
          const fresh = yield* details.readFreshDetail(pullRequest)
          if (fresh._tag !== 'Found') {
            return fresh
          }
          const refusal = pullRequestLabelsChangeRefusal({
            viewerMayLabel: fresh.detail.viewerMayLabel,
            forgeName: strategy.value.forgeName,
            number: fresh.detail.number,
          })
          if (refusal !== null) {
            yield* announceAttemptedWrite(pullRequest)
            return { _tag: 'NotPermitted', message: refusal } satisfies ChangeLabelsOutput
          }
          const result = yield* Effect.result(strategy.value.changeLabels(pullRequest, { add, remove }))
          yield* announceAttemptedWrite(pullRequest)

          if (result._tag === 'Failure') {
            return pullRequestReadFailureOf(strategy.value, result.failure)
          }
          return result.success
        }),
      )
    })

    return PullRequestLabels.of({ labelCandidates, changeLabels })
  })

export const layerPullRequestLabels = Layer.effect(PullRequestLabels, makePullRequestLabels)
