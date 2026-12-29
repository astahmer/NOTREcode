import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { ChangedImageShownDiff, PullRequestChangedImageOutput } from '../../contracts/pull-request-image-contract.ts'
import { PullRequestFileStatus, RepositoryFilePath } from '../../domain/pull-request-files.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { DrawnChangedImage } from './changed-images-state.ts'

const ChangedImageRequestFields = {
  pullRequest: PullRequestTarget,
  shownDiff: ChangedImageShownDiff,
  path: RepositoryFilePath,
  previousPath: Schema.NullOr(RepositoryFilePath),
  status: PullRequestFileStatus,
  diffKey: Schema.String,
}
type ChangedImageRequestFields = Schema.Struct.Type<typeof ChangedImageRequestFields>

export const ChangedImageMessage = UiSchema.TaggedEnum({
  PressedShowImage: ChangedImageRequestFields,
  PressedTryAgain: ChangedImageRequestFields,
  Loaded: { diffKey: Schema.String, path: RepositoryFilePath, output: PullRequestChangedImageOutput },
  Failed: { diffKey: Schema.String, path: RepositoryFilePath, message: Schema.String },
  ImageDrawn: {
    diffKey: Schema.String,
    path: RepositoryFilePath,
    side: Schema.Literals(['before', 'after']),
    drawn: Schema.NullOr(DrawnChangedImage),
  },
  CompletedFocus: { path: RepositoryFilePath },
})
export type ChangedImageMessage = typeof ChangedImageMessage.Type
