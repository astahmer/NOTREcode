import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { gotReactorMessage, PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { readPullRequestReactors } from '../queries/get-pull-request-reactors.ts'
import { ReactorMessage } from './reactor-state.ts'

export class ReadPullRequestReactors extends Command.Service<ReadPullRequestReactors>()('pr-cockpit/ReadPullRequestReactors', {
  args: {
    pullRequest: PullRequestTarget,
    subjectId: Schema.NullOr(Schema.NonEmptyString),
    signature: Schema.String,
  },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
  group: ['pullRequest', 'subjectId'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, subjectId, signature }) =>
        readPullRequestReactors(pullRequest, subjectId, signature).pipe(
          Effect.match({
            onSuccess: output =>
              gotReactorMessage(
                output._tag === 'Found'
                  ? ReactorMessage.Loaded({ pullRequest, subjectId, signature, reactions: output.reactors.reactions })
                  : ReactorMessage.Failed({ pullRequest, subjectId, signature }),
              ),
            onFailure: () => gotReactorMessage(ReactorMessage.Failed({ pullRequest, subjectId, signature })),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}
