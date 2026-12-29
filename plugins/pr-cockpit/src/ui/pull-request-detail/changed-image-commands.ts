import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { ChangedImageShownDiff } from '../../contracts/pull-request-image-contract.ts'
import { PullRequestFileStatus, RepositoryFilePath } from '../../domain/pull-request-files.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { readPullRequestChangedImage } from '../queries/get-pull-request-changed-image.ts'
import { ChangedImageMessage } from './changed-image-message.ts'
import { gotChangedImageMessage, PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'

export class ReadPullRequestChangedImage extends Command.Service<ReadPullRequestChangedImage>()('pr-cockpit/ReadPullRequestChangedImage', {
  args: {
    pullRequest: PullRequestTarget,
    shownDiff: ChangedImageShownDiff,
    path: RepositoryFilePath,
    previousPath: Schema.NullOr(RepositoryFilePath),
    status: PullRequestFileStatus,
    diffKey: Schema.String,
  },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
  group: ['diffKey', 'path'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return args => {
        const { diffKey, path, ...input } = args
        return readPullRequestChangedImage({ ...input, path }).pipe(
          Effect.match({
            onSuccess: output => gotChangedImageMessage(ChangedImageMessage.Loaded({ diffKey, path, output })),
            onFailure: failure => gotChangedImageMessage(ChangedImageMessage.Failed({ diffKey, path, message: failure.message })),
          }),
          Effect.provideService(KernelClient, client),
        )
      }
    }),
  )
}
