import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { pullRequestTextEditResults, PullRequestTextEdit } from '../domain/pull-request-text-edit.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const EditPullRequestTextInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  edit: PullRequestTextEdit,
})
export type EditPullRequestTextInput = typeof EditPullRequestTextInput.Type

export const PullRequestTextEditOutput = Schema.TaggedUnion({
  ...pullRequestTextEditResults,
  ...pullRequestReadFailures,
})
export type PullRequestTextEditOutput = typeof PullRequestTextEditOutput.Type

export const prCockpitPullRequestsEditText = defineOperation({
  id: 'prCockpit.pullRequests.editText',
  kind: 'mutation',
  personOnly: {
    step: 'save the title or description in PR Cockpit',
    undo: 'change it back in PR Cockpit',
  },
  exposure: ['ui'],
  description:
    'Edits one pull request’s title or description for the PR Cockpit panels, as the signed-in person. Reads the pull request fresh first, refuses when the viewer may not edit it, and compares the exact text the person started from with the forge’s current text: when they differ it answers ChangedOnForge with the current text and writes nothing. Afterwards clears the shared answers about it and tells every open panel to read again. Other people see what it writes. Runs only when the person asked, from a PR Cockpit panel; never an agent tool.',
  input: EditPullRequestTextInput,
  output: PullRequestTextEditOutput,
})
