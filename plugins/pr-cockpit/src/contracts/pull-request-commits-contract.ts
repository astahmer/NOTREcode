import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { CommitSha, PullRequestCommitFiles, PullRequestCommits } from '../domain/pull-request-commits.ts'
import { PULL_REQUEST_FILES_LIMIT, PullRequestFilesPage } from '../domain/pull-request-files.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const PullRequestCommitsOutput = Schema.TaggedUnion({
  Found: {
    commits: PullRequestCommits,
    fetchedAt: Schema.DateTimeUtcFromString,
  },
  ...pullRequestReadFailures,
})
export type PullRequestCommitsOutput = typeof PullRequestCommitsOutput.Type

export const prCockpitPullRequestsCommits = defineOperation({
  id: 'prCockpit.pullRequests.commits',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The commits of one pull request for the PR Cockpit Pull request panel: full SHAs, first line of each message, author, committed date and whether each is a merge, up to the newest 300 commits in GitHub’s order, with the head SHA and whether older commits remain; or a sign-in, not-found or forge failure outcome. Answers are shared for 60 seconds, or until the pull request is seen to change. Read-only.',
  input: PullRequestTarget,
  output: PullRequestCommitsOutput,
})

export const PullRequestCommitFilesInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  sha: CommitSha,
  page: Schema.optionalKey(PullRequestFilesPage).annotate({
    description: 'The later page of 100 files to read; left out for the first read of up to 300 files.',
  }),
})
export type PullRequestCommitFilesInput = typeof PullRequestCommitFilesInput.Type

export const PullRequestCommitFilesOutput = Schema.TaggedUnion({
  Found: {
    commitFiles: PullRequestCommitFiles,
    fetchedAt: Schema.DateTimeUtcFromString,
  },
  CommitNotFound: { message: Schema.String },
  ...pullRequestReadFailures,
})
export type PullRequestCommitFilesOutput = typeof PullRequestCommitFilesOutput.Type

export const prCockpitPullRequestsCommitFiles = defineOperation({
  id: 'prCockpit.pullRequests.commitFiles',
  kind: 'query',
  exposure: ['ui'],
  description: `The files one commit of a pull request changes for the PR Cockpit Pull request panel, compared with its first parent: path, status, line counts and unified diff. Without page, up to the first 300 files in three pages of 100; with page, that one later page of 100. Stops at GitHub’s ${PULL_REQUEST_FILES_LIMIT} files. The patch limit applies to each page read. With the commit SHA, first parent, whether it is a merge and whether more files remain; or a sign-in, commit-not-found, not-found or forge failure outcome. Answers are shared for 60 seconds; a new push does not drop them, and an explicit refresh does. Read-only.`,
  input: PullRequestCommitFilesInput,
  output: PullRequestCommitFilesOutput,
})
