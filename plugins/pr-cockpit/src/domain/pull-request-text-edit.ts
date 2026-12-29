import { Schema } from 'effect'

export const PULL_REQUEST_TITLE_MAX_LENGTH = 256
export const PULL_REQUEST_DESCRIPTION_MAX_LENGTH = 65_536

const isTitled = Schema.makeFilter((title: string) => title.trim() !== '' || 'expected a title')

export const PullRequestTextEdit = Schema.TaggedUnion({
  Title: {
    title: Schema.String.check(isTitled, Schema.isMaxLength(PULL_REQUEST_TITLE_MAX_LENGTH)),
    expectedTitle: Schema.String,
  },
  Description: {
    body: Schema.String.check(Schema.isMaxLength(PULL_REQUEST_DESCRIPTION_MAX_LENGTH)),
    expectedBody: Schema.String,
  },
})
export type PullRequestTextEdit = typeof PullRequestTextEdit.Type

export const pullRequestTextEditResults = {
  Done: {},
  ChangedOnForge: { current: Schema.String },
  NotPermitted: { message: Schema.String },
  Blocked: { message: Schema.String },
}

export const PullRequestTextEditResult = Schema.TaggedUnion(pullRequestTextEditResults)
export type PullRequestTextEditResult = typeof PullRequestTextEditResult.Type
