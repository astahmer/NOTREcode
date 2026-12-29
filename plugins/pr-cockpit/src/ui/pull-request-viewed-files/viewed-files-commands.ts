import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsSetFileViewed } from '../../contracts/pull-request-viewed-files-contract.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { gotViewedFilesMessage, PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { readPullRequestViewedFiles } from '../queries/get-pull-request-viewed-files.ts'
import { ViewedFilesMessage } from './viewed-files-message.ts'

export class ReadPullRequestViewedFiles extends Command.Service<ReadPullRequestViewedFiles>()('pr-cockpit/ReadPullRequestViewedFiles', {
  args: {
    pullRequest: PullRequestTarget,
    readSeq: Schema.Int,
    afterWrite: Schema.Int,
    after: Schema.optionalKey(Schema.NullOr(Schema.String)),
  },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, readSeq, afterWrite, after }) =>
        readPullRequestViewedFiles(pullRequest, afterWrite, after).pipe(
          Effect.match({
            onSuccess: output =>
              gotViewedFilesMessage(
                ViewedFilesMessage.LoadedViewedFiles({ pullRequest, readSeq, afterWrite, ...(after === undefined ? null : { after }), output }),
              ),
            onFailure: failure =>
              gotViewedFilesMessage(
                ViewedFilesMessage.FailedReadViewedFiles({
                  pullRequest,
                  readSeq,
                  afterWrite,
                  ...(after === undefined ? null : { after }),
                  message: failure.message,
                }),
              ),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class WritePullRequestFileViewed extends Command.Service<WritePullRequestFileViewed>()('pr-cockpit/WritePullRequestFileViewed', {
  args: {
    pullRequest: PullRequestTarget,
    path: Schema.NonEmptyString,
    viewed: Schema.Boolean,
    expectedHeadSha: Schema.NonEmptyString,
    writeId: Schema.Int,
  },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
  group: ['path'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, path, viewed, expectedHeadSha, writeId }) => {
        const write = { path, viewed, expectedHeadSha }
        return client.invoke(prCockpitPullRequestsSetFileViewed, { pullRequest, ...write }).pipe(
          Effect.match({
            onSuccess: output => gotViewedFilesMessage(ViewedFilesMessage.SucceededWriteFile({ pullRequest, write, writeId, output })),
            onFailure: error => gotViewedFilesMessage(ViewedFilesMessage.FailedWriteFile({ pullRequest, write, writeId, message: explainError(error).text })),
          }),
        )
      }
    }),
  )
}
