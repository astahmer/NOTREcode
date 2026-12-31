import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { pullRequestFileViewedResults, PullRequestFileViewedWrite, PullRequestViewedFiles } from '../domain/pull-request-viewed-files.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const PullRequestViewedFilesOutput = Schema.TaggedUnion({
  Found: {
    viewedFiles: PullRequestViewedFiles,
    fetchedAt: Schema.DateTimeUtcFromString,
  },
  ...pullRequestReadFailures,
})
export type PullRequestViewedFilesOutput = typeof PullRequestViewedFilesOutput.Type

export const PullRequestViewedFilesInput = Schema.Struct({
  ...PullRequestTarget.fields,
  afterWrite: Schema.Int.annotate({
    description:
      'How many file-mark writes the panel has seen settle. The forge does not use it: it only keeps a read asked after a write was answered from sharing an identical read that left before it.',
  }),
  after: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
    description: 'The nextCursor of an earlier answer, to read the states of the next 100 files only when they are loaded.',
  }),
})
export type PullRequestViewedFilesInput = typeof PullRequestViewedFilesInput.Type

export const prCockpitPullRequestsViewedFiles = defineOperation({
  id: 'prCockpit.pullRequests.viewedFiles',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Which files of one pull request are marked as viewed on the code host for the PR Cockpit Files changed list: the head commit, each file’s state (viewed, unviewed, or changed since viewed) by path, whether the list stopped before every file, and nextCursor when a later page can be read; or a sign-in, not-found or forge failure outcome. Without after, reads up to 3 pages of 100 files; with after, reads the one page after that cursor. Read from the forge each time. Read-only. The input’s afterWrite is not used by the forge: it helps keep a read asked after a mark write settled from sharing an older answer.',
  input: PullRequestViewedFilesInput,
  output: PullRequestViewedFilesOutput,
})

export const SetPullRequestFileViewedInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  ...PullRequestFileViewedWrite.fields,
})
export type SetPullRequestFileViewedInput = typeof SetPullRequestFileViewedInput.Type

export const PullRequestFileViewedOutput = Schema.TaggedUnion({
  ...pullRequestFileViewedResults,
  ...pullRequestReadFailures,
})
export type PullRequestFileViewedOutput = typeof PullRequestFileViewedOutput.Type

export const prCockpitPullRequestsSetFileViewed = defineOperation({
  id: 'prCockpit.pullRequests.setFileViewed',
  kind: 'mutation',
  personOnly: 'mark the file viewed or unviewed in PR Cockpit',
  exposure: ['ui'],
  description:
    'Marks or unmarks one file of a pull request as viewed on the code host for the PR Cockpit Files changed list, as the signed-in person: marking as viewed is pinned to the head commit the person saw (refused when the head moved, and taken back when it moved during the write), and removing the mark needs no head check; says when the forge did not confirm a write. Checks the pull request on a fresh read first. Runs only when the person asked, from a PR Cockpit panel; never an agent tool.',
  input: SetPullRequestFileViewedInput,
  output: PullRequestFileViewedOutput,
})
