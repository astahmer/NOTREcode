import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { FileDiffUnavailableReason } from '../domain/pull-request-file-diff.ts'
import { PullRequestFileStatus, RepositoryFilePath } from '../domain/pull-request-files.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'
import { PullRequestShownDiff } from './pull-request-shown-diff.ts'

export const PullRequestFileDiffInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  shownDiff: PullRequestShownDiff,
  path: RepositoryFilePath,
  previousPath: Schema.NullOr(RepositoryFilePath),
  status: PullRequestFileStatus,
  additions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  deletions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type PullRequestFileDiffInput = typeof PullRequestFileDiffInput.Type

export const PullRequestFileDiffOutput = Schema.TaggedUnion({
  Found: { patch: Schema.String },
  Unavailable: { reason: Schema.Literals(FileDiffUnavailableReason) },
  ...pullRequestReadFailures,
})
export type PullRequestFileDiffOutput = typeof PullRequestFileDiffOutput.Type

export const prCockpitPullRequestsFileDiff = defineOperation({
  id: 'prCockpit.pullRequests.fileDiff',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The unified diff of one file of a pull request at the exact shown revisions (merge base to head for all changes, or one commit), for a diff too large to show in the PR Cockpit Files changed list. First uses the file list page if it carries the patch, else reads the diff of the compare or commit up to 32 MB and cuts this file out; the patch must parse and match the file’s line counts. Answers unavailable with a reason when too large, refused by GitHub, absent, not text, missing, timed out or failed, or a sign-in, not-found or forge failure outcome. Read-only.',
  input: PullRequestFileDiffInput,
  output: PullRequestFileDiffOutput,
})
