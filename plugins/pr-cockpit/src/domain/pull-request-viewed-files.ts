import { Schema } from 'effect'
import { pullRequestWriteResults } from './pull-request-action.ts'

export const ViewedFileState = Schema.Literals(['viewed', 'unviewed', 'changed-since-viewed'])
export type ViewedFileState = typeof ViewedFileState.Type

export const PULL_REQUEST_VIEWED_FILES_PAGE_SIZE = 100
export const PULL_REQUEST_VIEWED_FILES_FIRST_PAGES = 3

export interface PullRequestViewedFilesReadRequest {
  readonly after?: string | null
}

export const PullRequestViewedFiles = Schema.Struct({
  headSha: Schema.String,
  states: Schema.Record(Schema.String, ViewedFileState),
  truncated: Schema.Boolean,
  nextCursor: Schema.optionalKey(Schema.String),
})
export type PullRequestViewedFiles = typeof PullRequestViewedFiles.Type

export const PullRequestFileViewedWrite = Schema.Struct({
  path: Schema.NonEmptyString,
  viewed: Schema.Boolean,
  expectedHeadSha: Schema.NonEmptyString.annotate({ description: 'The head commit the person saw; marking as viewed is refused when the head moved.' }),
})
export type PullRequestFileViewedWrite = typeof PullRequestFileViewedWrite.Type

export const pullRequestFileViewedResults = {
  ...pullRequestWriteResults,
  Unconfirmed: { message: Schema.String },
}

export const PullRequestFileViewedResult = Schema.TaggedUnion(pullRequestFileViewedResults)
export type PullRequestFileViewedResult = typeof PullRequestFileViewedResult.Type

export interface ViewedCount {
  readonly viewed: number
  readonly total: number
}

export const viewedStateOf = (states: Readonly<Record<string, ViewedFileState>>, path: string): ViewedFileState =>
  Object.hasOwn(states, path) ? (states[path] ?? 'unviewed') : 'unviewed'

export const viewedCount = (files: ReadonlyArray<{ readonly path: string }>, states: Readonly<Record<string, ViewedFileState>>): ViewedCount => {
  let viewed = 0
  for (const file of files) {
    if (viewedStateOf(states, file.path) === 'viewed') {
      viewed += 1
    }
  }
  return { viewed, total: files.length }
}
