import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { PullRequestShownDiff } from '../../contracts/pull-request-shown-diff.ts'
import { RepositoryFilePath } from '../../domain/pull-request-files.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { readPullRequestFileText } from '../queries/get-pull-request-file-text.ts'
import { PatchExpansionMessage } from './patch-expansion-message.ts'
import { gotPatchExpansionMessage, PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import { highlightToneSources, ToneSource } from './pull-request-file-tones.ts'

export class ReadPullRequestFileText extends Command.Service<ReadPullRequestFileText>()('pr-cockpit/ReadPullRequestFileText', {
  args: {
    pullRequest: PullRequestTarget,
    shownDiff: PullRequestShownDiff,
    path: RepositoryFilePath,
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
        return readPullRequestFileText({ ...input, path }).pipe(
          Effect.match({
            onSuccess: output => gotPatchExpansionMessage(PatchExpansionMessage.Loaded({ diffKey, path, output })),
            onFailure: failure => gotPatchExpansionMessage(PatchExpansionMessage.Failed({ diffKey, path, message: failure.message })),
          }),
          Effect.provideService(KernelClient, client),
        )
      }
    }),
  )
}

export class HighlightPatchText extends Command.Service<HighlightPatchText>()('pr-cockpit/HighlightPatchText', {
  args: { diffKey: Schema.String, path: RepositoryFilePath, source: ToneSource },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ diffKey, path, source }) =>
    highlightToneSources([source]).pipe(
      Effect.map(tones => gotPatchExpansionMessage(PatchExpansionMessage.Highlighted({ diffKey, path, tones: tones[path] ?? {} }))),
    ),
  )
}
