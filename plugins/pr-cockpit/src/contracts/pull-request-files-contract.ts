import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PULL_REQUEST_FILES_LIMIT, PullRequestFiles, PullRequestFilesPage } from '../domain/pull-request-files.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const PullRequestFilesInput = Schema.Struct({
  ...PullRequestTarget.fields,
  page: Schema.optionalKey(PullRequestFilesPage).annotate({
    description: 'The later page of 100 files to read; needs expectedHeadSha and is left out for the first read of up to 300 files.',
  }),
  expectedHeadSha: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The head commit whose files the panel shows; a later page that belongs to another head is not listed.',
  }),
}).check(Schema.makeFilter(input => input.page === undefined || input.expectedHeadSha !== undefined || 'expected expectedHeadSha when page is given'))
export type PullRequestFilesInput = typeof PullRequestFilesInput.Type

export const PullRequestFilesOutput = Schema.TaggedUnion({
  Found: {
    files: PullRequestFiles,
    fetchedAt: Schema.DateTimeUtcFromString,
  },
  HeadMoved: {
    headSha: Schema.String,
    fetchedAt: Schema.DateTimeUtcFromString,
  },
  ...pullRequestReadFailures,
})
export type PullRequestFilesOutput = typeof PullRequestFilesOutput.Type

export const prCockpitPullRequestsFiles = defineOperation({
  id: 'prCockpit.pullRequests.files',
  kind: 'query',
  exposure: ['ui'],
  description: `The files one pull request changes for the PR Cockpit Pull request panel: path, status, line counts and unified diff. Without page, up to the first 300 files in three pages of 100; with page and expectedHeadSha, that one later page of 100, or HeadMoved when the files belong to another head. Stops at GitHub’s ${PULL_REQUEST_FILES_LIMIT} files. The patch limit applies to each page read. Answers are shared for 60 seconds, or until the pull request is seen to change. Read-only.`,
  input: PullRequestFilesInput,
  output: PullRequestFilesOutput,
})
