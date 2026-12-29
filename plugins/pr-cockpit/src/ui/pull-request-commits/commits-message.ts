import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { PullRequestCommitFilesOutput, PullRequestCommitsOutput } from '../../contracts/pull-request-commits-contract.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { PullRequestFileTones } from '../pull-request-detail/pull-request-file-tones.ts'

export const CommitsMessage = UiSchema.TaggedEnum({
  OpenedChooser: {},
  CancelledChooser: {},
  PickedCommit: { sha: Schema.String },
  PickedAllChanges: {},
  RetriedList: {},
  RetriedCommit: {},
  ToggledCommitFile: { path: Schema.String, open: Schema.Boolean },
  ToggledAllCommitFiles: { open: Schema.Boolean, paths: Schema.optionalKey(Schema.Array(Schema.String)) },
  LoadedCommits: { pullRequest: PullRequestTarget, output: PullRequestCommitsOutput },
  FailedReadCommits: { pullRequest: PullRequestTarget, message: Schema.String },
  LoadedCommitFiles: { pullRequest: PullRequestTarget, sha: Schema.String, output: PullRequestCommitFilesOutput },
  FailedReadCommitFiles: { pullRequest: PullRequestTarget, sha: Schema.String, message: Schema.String },
  LoadedMoreCommitFiles: {
    pullRequest: PullRequestTarget,
    sha: Schema.String,
    page: Schema.Int,
    output: PullRequestCommitFilesOutput,
  },
  FailedReadMoreCommitFiles: {
    pullRequest: PullRequestTarget,
    sha: Schema.String,
    page: Schema.Int,
    message: Schema.String,
  },
  HighlightedCommitFiles: { sha: Schema.String, tones: PullRequestFileTones, diffKey: Schema.optionalKey(Schema.String) },
})
export type CommitsMessage = typeof CommitsMessage.Type
