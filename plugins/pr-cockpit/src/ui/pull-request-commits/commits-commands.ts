import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { highlightToneSources, ToneSource } from '../pull-request-detail/pull-request-file-tones.ts'
import { readPullRequestCommitFiles } from '../queries/get-pull-request-commit-files.ts'
import { readPullRequestCommits } from '../queries/get-pull-request-commits.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'
import { CommitsMessage } from './commits-message.ts'

export class ReadPullRequestCommits extends Command.Service<ReadPullRequestCommits>()('pr-cockpit/ReadPullRequestCommits', {
  args: { pullRequest: PullRequestTarget },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest }) =>
        readPullRequestCommits(pullRequest).pipe(
          Effect.match({
            onSuccess: output => PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.LoadedCommits({ pullRequest, output }) }),
            onFailure: failure =>
              PullRequestDetailPanelMessage.GotCommitsMessage({
                message: CommitsMessage.FailedReadCommits({ pullRequest, message: failure.message }),
              }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class ReadPullRequestCommitFiles extends Command.Service<ReadPullRequestCommitFiles>()('pr-cockpit/ReadPullRequestCommitFiles', {
  args: { pullRequest: PullRequestTarget, sha: Schema.String },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, sha }) =>
        readPullRequestCommitFiles({ pullRequest, sha }).pipe(
          Effect.match({
            onSuccess: output => PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.LoadedCommitFiles({ pullRequest, sha, output }) }),
            onFailure: failure =>
              PullRequestDetailPanelMessage.GotCommitsMessage({
                message: CommitsMessage.FailedReadCommitFiles({ pullRequest, sha, message: failure.message }),
              }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class HighlightPullRequestCommitFiles extends Command.Service<HighlightPullRequestCommitFiles>()('pr-cockpit/HighlightPullRequestCommitFiles', {
  args: { sha: Schema.String, sources: Schema.Array(ToneSource), diffKey: Schema.String },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ sha, sources, diffKey }) =>
    highlightToneSources(sources).pipe(
      Effect.map(tones => PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha, tones, diffKey }) })),
    ),
  )
}

export class ReadMorePullRequestCommitFiles extends Command.Service<ReadMorePullRequestCommitFiles>()('pr-cockpit/ReadMorePullRequestCommitFiles', {
  args: { pullRequest: PullRequestTarget, sha: Schema.String, page: Schema.Int },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, sha, page }) =>
        readPullRequestCommitFiles({ pullRequest, sha, page }).pipe(
          Effect.match({
            onSuccess: output =>
              PullRequestDetailPanelMessage.GotCommitsMessage({
                message:
                  output._tag === 'Found'
                    ? CommitsMessage.LoadedMoreCommitFiles({ pullRequest, sha, page, output })
                    : CommitsMessage.FailedReadMoreCommitFiles({
                        pullRequest,
                        sha,
                        page,
                        message: output._tag === 'CommitNotFound' ? output.message : readFailureMessage(output),
                      }),
              }),
            onFailure: failure =>
              PullRequestDetailPanelMessage.GotCommitsMessage({
                message: CommitsMessage.FailedReadMoreCommitFiles({ pullRequest, sha, page, message: failure.message }),
              }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}
