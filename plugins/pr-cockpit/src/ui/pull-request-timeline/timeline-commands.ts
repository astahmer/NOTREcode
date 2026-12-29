import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { readPullRequestTimeline } from '../queries/get-pull-request-timeline.ts'

export class ReadPullRequestTimeline extends Command.Service<ReadPullRequestTimeline>()('pr-cockpit/ReadPullRequestTimeline', {
  args: { pullRequest: PullRequestTarget, before: Schema.NullOr(Schema.String) },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, before }) =>
        readPullRequestTimeline({ pullRequest, before }).pipe(
          Effect.match({
            onSuccess: page => PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({ pullRequest, before, page }),
            onFailure: failure => PullRequestDetailPanelMessage.FailedReadPullRequestTimeline({ pullRequest, before, failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}
