import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { PullRequestFileTextOutput } from '../../contracts/pull-request-file-text-contract.ts'
import { PullRequestShownDiff } from '../../contracts/pull-request-shown-diff.ts'
import { RepositoryFilePath } from '../../domain/pull-request-files.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { PatchGapPress } from './patch-expansion-state.ts'
import { FileTones } from './pull-request-file-tones.ts'

export const PatchExpansionRequestFields = {
  pullRequest: PullRequestTarget,
  shownDiff: PullRequestShownDiff,
  path: RepositoryFilePath,
  diffKey: Schema.String,
}
export type PatchExpansionRequestFields = Schema.Struct.Type<typeof PatchExpansionRequestFields>

export const PatchExpansionMessage = UiSchema.TaggedEnum({
  PressedGap: { ...PatchExpansionRequestFields, gapIndex: Schema.Int, press: PatchGapPress },
  PressedTryAgain: { ...PatchExpansionRequestFields, gapIndex: Schema.Int },
  Loaded: { diffKey: Schema.String, path: RepositoryFilePath, output: PullRequestFileTextOutput },
  Failed: { diffKey: Schema.String, path: RepositoryFilePath, message: Schema.String },
  Highlighted: { diffKey: Schema.String, path: RepositoryFilePath, tones: FileTones },
  Focused: {},
})
export type PatchExpansionMessage = typeof PatchExpansionMessage.Type
