import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestAction } from '../domain/pull-request-action.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const RunPullRequestActionInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  action: PullRequestAction,
})
export type RunPullRequestActionInput = typeof RunPullRequestActionInput.Type

const actionReadFailures = {
  ...pullRequestReadFailures,
  ForgeRequestFailed: { ...pullRequestReadFailures.ForgeRequestFailed, unknown: Schema.optionalKey(Schema.Boolean) },
} as const

export const PullRequestActionOutput = Schema.TaggedUnion({
  Done: {},
  HeadMoved: { headSha: Schema.String },
  NotPermitted: { message: Schema.String },
  Blocked: { message: Schema.String },
  ...actionReadFailures,
})
export type PullRequestActionOutput = typeof PullRequestActionOutput.Type

export const prCockpitPullRequestsRunAction = defineOperation({
  id: 'prCockpit.pullRequests.runAction',
  kind: 'mutation',
  personOnly: {
    step: 'confirm the action on the pull request in PR Cockpit',
    undo: 'take the opposite action on the pull request; a merge comes back out only by reverting its merge commit on the forge',
  },
  exposure: ['ui'],
  description:
    'Runs one action on a pull request for the PR Cockpit panels: marks a draft ready for review, merges it with a method the repository allows pinned to the head commit the person saw (refused when the head moved), closes or reopens it (an already closed or open one succeeds without a change; a merged one is refused in words), enables or disables auto-merge, deletes the head branch, or opens a revert pull request. Checks the forge’s capabilities, the viewer’s permissions and the pull request’s state on a fresh read first; afterwards clears the shared answers about it, reads its thread links again and tells every open panel to read again. Runs only when the person asked, from a PR Cockpit panel; never an agent tool.',
  input: RunPullRequestActionInput,
  output: PullRequestActionOutput,
})
