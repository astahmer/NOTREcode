import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { PullRequestFileViewedOutput, PullRequestViewedFilesOutput } from '../../contracts/pull-request-viewed-files-contract.ts'
import { PullRequestFileViewedWrite } from '../../domain/pull-request-viewed-files.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'

export const ViewedFilesMessage = UiSchema.TaggedEnum({
  ClickedToggle: { path: Schema.String },
  RetriedRead: {},
  LoadedViewedFiles: {
    pullRequest: PullRequestTarget,
    readSeq: Schema.Int,
    afterWrite: Schema.Int,
    after: Schema.optionalKey(Schema.NullOr(Schema.String)),
    output: PullRequestViewedFilesOutput,
  },
  FailedReadViewedFiles: {
    pullRequest: PullRequestTarget,
    readSeq: Schema.Int,
    afterWrite: Schema.Int,
    after: Schema.optionalKey(Schema.NullOr(Schema.String)),
    message: Schema.String,
  },
  SucceededWriteFile: {
    pullRequest: PullRequestTarget,
    write: PullRequestFileViewedWrite,
    writeId: Schema.Int,
    output: PullRequestFileViewedOutput,
  },
  FailedWriteFile: {
    pullRequest: PullRequestTarget,
    write: PullRequestFileViewedWrite,
    writeId: Schema.Int,
    message: Schema.String,
  },
  CompletedFocusToggle: {},
})
export type ViewedFilesMessage = typeof ViewedFilesMessage.Type
