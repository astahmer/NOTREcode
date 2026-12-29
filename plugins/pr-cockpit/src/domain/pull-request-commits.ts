import { Schema } from 'effect'
import { PullRequestFile } from './pull-request-files.ts'

export const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/u)).annotate({
  description: 'A commit SHA: 40 to 64 lowercase hexadecimal characters',
})
export type CommitSha = typeof CommitSha.Type

export const PullRequestCommit = Schema.Struct({
  sha: Schema.String,
  message: Schema.String,
  author: Schema.NullOr(Schema.String),
  committedAt: Schema.DateTimeUtcFromString,
  isMerge: Schema.Boolean,
})
export type PullRequestCommit = typeof PullRequestCommit.Type

export const PullRequestCommits = Schema.Struct({
  headSha: Schema.String,
  commits: Schema.Array(PullRequestCommit),
  truncated: Schema.Boolean,
})
export type PullRequestCommits = typeof PullRequestCommits.Type

export const PullRequestCommitFiles = Schema.Struct({
  sha: Schema.String,
  parentSha: Schema.NullOr(Schema.String),
  isMerge: Schema.Boolean,
  files: Schema.Array(PullRequestFile),
  truncated: Schema.Boolean,
})
export type PullRequestCommitFiles = typeof PullRequestCommitFiles.Type

export interface PullRequestCommitFilesReadRequest {
  readonly page?: number
}

export const newestCommitsFirst = (commits: ReadonlyArray<PullRequestCommit>): ReadonlyArray<PullRequestCommit> => commits.toReversed()
