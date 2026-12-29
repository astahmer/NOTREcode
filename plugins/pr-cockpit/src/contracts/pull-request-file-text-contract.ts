import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { RepositoryFilePath } from '../domain/pull-request-files.ts'
import { FileTextUnavailableReason } from '../domain/pull-request-file-text.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'
import { PullRequestShownDiff } from './pull-request-shown-diff.ts'

export const PullRequestFileTextInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  shownDiff: PullRequestShownDiff,
  path: RepositoryFilePath,
})
export type PullRequestFileTextInput = typeof PullRequestFileTextInput.Type

export const PullRequestFileTextOutput = Schema.TaggedUnion({
  Found: { text: Schema.String },
  Unavailable: { reason: Schema.Literals(FileTextUnavailableReason) },
  ...pullRequestReadFailures,
})
export type PullRequestFileTextOutput = typeof PullRequestFileTextOutput.Type

export const prCockpitPullRequestsFileText = defineOperation({
  id: 'prCockpit.pullRequests.fileText',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The UTF-8 text of one file of a pull request at the new side of the shown diff (the head commit for all changes, or the commit of a one-commit diff), for showing the unchanged lines around its hunks in the PR Cockpit Files changed list. Up to 1 MB; unavailable with a reason when too large, not UTF-8 text, missing, timed out or another read failure; or a sign-in, not-found or forge failure outcome. Read-only.',
  input: PullRequestFileTextInput,
  output: PullRequestFileTextOutput,
})
