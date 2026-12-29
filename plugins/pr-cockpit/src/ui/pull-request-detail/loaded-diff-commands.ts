import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { PullRequestShownDiff } from '../../contracts/pull-request-shown-diff.ts'
import { PullRequestFileStatus, RepositoryFilePath } from '../../domain/pull-request-files.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { readPullRequestFileDiff } from '../queries/get-pull-request-file-diff.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'
import { LoadedDiffMessage } from './loaded-diff-message.ts'
import { gotLoadedDiffMessage, PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import { highlightToneSources, ToneSource } from './pull-request-file-tones.ts'

export class ReadPullRequestFileDiff extends Command.Service<ReadPullRequestFileDiff>()('pr-cockpit/ReadPullRequestFileDiff', {
  args: {
    pullRequest: PullRequestTarget,
    shownDiff: PullRequestShownDiff,
    path: RepositoryFilePath,
    previousPath: Schema.NullOr(RepositoryFilePath),
    status: PullRequestFileStatus,
    additions: Schema.Int,
    deletions: Schema.Int,
    diffKey: Schema.String,
  },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return args => {
        const { diffKey, path, ...input } = args
        return readPullRequestFileDiff({ ...input, path }).pipe(
          Effect.match({
            onSuccess: output =>
              output._tag === 'Found'
                ? gotLoadedDiffMessage(LoadedDiffMessage.Loaded({ diffKey, path, patch: output.patch }))
                : output._tag === 'Unavailable'
                  ? gotLoadedDiffMessage(LoadedDiffMessage.Unavailable({ diffKey, path, reason: output.reason }))
                  : gotLoadedDiffMessage(LoadedDiffMessage.Failed({ diffKey, path, message: readFailureMessage(output) })),
            onFailure: failure => gotLoadedDiffMessage(LoadedDiffMessage.Failed({ diffKey, path, message: failure.message })),
          }),
          Effect.provideService(KernelClient, client),
        )
      }
    }),
  )
}

export class HighlightLoadedDiff extends Command.Service<HighlightLoadedDiff>()('pr-cockpit/HighlightLoadedDiff', {
  args: { diffKey: Schema.String, path: RepositoryFilePath, sources: Schema.Array(ToneSource) },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ diffKey, path, sources }) =>
    highlightToneSources(sources).pipe(Effect.map(tones => gotLoadedDiffMessage(LoadedDiffMessage.Highlighted({ diffKey, path, tones })))),
  )
}
