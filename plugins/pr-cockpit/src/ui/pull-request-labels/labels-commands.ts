import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsChangeLabels, prCockpitPullRequestsLabelCandidates } from '../../contracts/pull-request-label-contracts.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { gotLabelsMessage, PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { LabelMessage } from './labels-state.ts'

export class ReadPullRequestLabelCandidates extends Command.Service<ReadPullRequestLabelCandidates>()('pr-cockpit/ReadPullRequestLabelCandidates', {
  args: { pullRequest: PullRequestTarget },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest }) =>
        client.invoke(prCockpitPullRequestsLabelCandidates, { pullRequest }).pipe(
          Effect.match({
            onSuccess: output => gotLabelsMessage(LabelMessage.LoadedLabelCandidates({ pullRequest, output })),
            onFailure: error => gotLabelsMessage(LabelMessage.FailedReadLabelCandidates({ pullRequest, message: explainError(error).text })),
          }),
        )
    }),
  )
}

export class ChangePullRequestLabels extends Command.Service<ChangePullRequestLabels>()('pr-cockpit/ChangePullRequestLabels', {
  args: { pullRequest: PullRequestTarget, writeId: Schema.Int, add: Schema.Array(Schema.String), remove: Schema.Array(Schema.String) },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, writeId, add, remove }) => {
        const change = { add, remove }
        return client.invoke(prCockpitPullRequestsChangeLabels, { pullRequest, add, remove }).pipe(
          Effect.match({
            onSuccess: output => gotLabelsMessage(LabelMessage.SucceededChangeLabels({ pullRequest, writeId, change, output })),
            onFailure: error => gotLabelsMessage(LabelMessage.FailedChangeLabels({ pullRequest, writeId, change, message: explainError(error).text })),
          }),
        )
      }
    }),
  )
}
