import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsEditText } from '../../contracts/pull-request-text-edit-contract.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { gotDescriptionMessage, PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import { DescriptionMessage } from './description-edit-message.ts'

export class EditPullRequestDescription extends Command.Service<EditPullRequestDescription>()('pr-cockpit/EditPullRequestDescription', {
  args: {
    pullRequest: PullRequestTarget,
    writeId: Schema.Int,
    body: Schema.String,
    expectedBody: Schema.String,
  },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
  group: ['pullRequest', 'writeId'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, writeId, body, expectedBody }) =>
        client.invoke(prCockpitPullRequestsEditText, { pullRequest, edit: { _tag: 'Description', body, expectedBody } }).pipe(
          Effect.match({
            onSuccess: output => gotDescriptionMessage(DescriptionMessage.SucceededEdit({ pullRequest, writeId, body, expectedBody, output })),
            onFailure: error =>
              gotDescriptionMessage(
                DescriptionMessage.FailedEdit({
                  pullRequest,
                  writeId,
                  body,
                  expectedBody,
                  message: explainError(error).text,
                }),
              ),
          }),
        )
    }),
  )
}
