import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { FileDiffUnavailableReason } from '../../domain/pull-request-file-diff.ts'
import { PullRequestShownDiff } from '../../contracts/pull-request-shown-diff.ts'
import { PullRequestFileStatus, RepositoryFilePath } from '../../domain/pull-request-files.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { PullRequestFileTones } from './pull-request-file-tones.ts'

export const LoadedDiffRequestFields = {
  pullRequest: PullRequestTarget,
  shownDiff: PullRequestShownDiff,
  path: RepositoryFilePath,
  previousPath: Schema.NullOr(RepositoryFilePath),
  status: PullRequestFileStatus,
  additions: Schema.Int,
  deletions: Schema.Int,
  diffKey: Schema.String,
}
export type LoadedDiffRequestFields = Schema.Struct.Type<typeof LoadedDiffRequestFields>

export const LoadedDiffMessage = UiSchema.TaggedEnum({
  PressedLoadDiff: LoadedDiffRequestFields,
  PressedTryAgain: LoadedDiffRequestFields,
  Loaded: { diffKey: Schema.String, path: RepositoryFilePath, patch: Schema.String },
  Unavailable: { diffKey: Schema.String, path: RepositoryFilePath, reason: Schema.Literals(FileDiffUnavailableReason) },
  Failed: { diffKey: Schema.String, path: RepositoryFilePath, message: Schema.String },
  ShowMoreLines: { diffKey: Schema.String, path: RepositoryFilePath },
  ShowNextLines: { diffKey: Schema.String, path: RepositoryFilePath, through: Schema.Int, spotKey: Schema.NullOr(Schema.String) },
  Highlighted: { diffKey: Schema.String, path: RepositoryFilePath, tones: PullRequestFileTones },
  Focused: {},
})
export type LoadedDiffMessage = typeof LoadedDiffMessage.Type
