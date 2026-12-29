import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsEditText } from '../../contracts/pull-request-text-edit-contract.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { gotTitleEditMessage, PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import { TitleEditMessage } from './pull-request-title-edit.ts'

export class EditPullRequestTitle extends Command.Service<EditPullRequestTitle>()('pr-cockpit/EditPullRequestTitle', {
  args: {
    pullRequest: PullRequestTarget,
    saveId: Schema.Int,
    title: Schema.String,
    draft: Schema.String,
    expectedTitle: Schema.String,
  },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, saveId, title, draft, expectedTitle }) => {
        const request = { pullRequest, saveId, title, draft, expectedTitle }
        return client.invoke(prCockpitPullRequestsEditText, { pullRequest, edit: { _tag: 'Title', title, expectedTitle } }).pipe(
          Effect.match({
            onSuccess: output => gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output })),
            onFailure: error => gotTitleEditMessage(TitleEditMessage.FailedSave({ request, message: explainError(error).text })),
          }),
        )
      }
    }),
  )
}
