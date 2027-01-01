import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { LabelChangeRefusal, PullRequestLabelCandidate } from '../domain/pull-request-labels.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const LabelCandidatesInput = Schema.Struct({
  pullRequest: PullRequestTarget,
})
export type LabelCandidatesInput = typeof LabelCandidatesInput.Type

export const LabelCandidatesOutput = Schema.TaggedUnion({
  Found: { labels: Schema.Array(PullRequestLabelCandidate), hasMore: Schema.Boolean },
  ...pullRequestReadFailures,
})
export type LabelCandidatesOutput = typeof LabelCandidatesOutput.Type

export const prCockpitPullRequestsLabelCandidates = defineOperation({
  id: 'prCockpit.pullRequests.labelCandidates',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The labels a repository offers for one pull request, sorted by name as far as the first page goes (hasMore says whether the repository has more), with applied labels missing from that page first, for the PR Cockpit Pull request panel’s label picker; or a sign-in, not-found or forge failure outcome. Read from the forge each time. Read-only.',
  input: LabelCandidatesInput,
  output: LabelCandidatesOutput,
})

export const ChangeLabelsInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  add: Schema.Array(Schema.String),
  remove: Schema.Array(Schema.String),
})
export type ChangeLabelsInput = typeof ChangeLabelsInput.Type

export const ChangeLabelsOutput = Schema.TaggedUnion({
  Done: {},
  PartlyChanged: { refused: Schema.Array(LabelChangeRefusal) },
  NotPermitted: { message: Schema.String },
  Blocked: { message: Schema.String },
  ...pullRequestReadFailures,
})
export type ChangeLabelsOutput = typeof ChangeLabelsOutput.Type

export const prCockpitPullRequestsChangeLabels = defineOperation({
  id: 'prCockpit.pullRequests.changeLabels',
  kind: 'mutation',
  personOnly: {
    step: 'change the labels in PR Cockpit',
    undo: 'change it back in PR Cockpit',
  },
  exposure: ['ui'],
  description:
    'Adds and removes labels on a pull request for the PR Cockpit panels, as the signed-in person: additions are sent together first, then removals one at a time (a label already off counts as done); no label is created. A failed addition never stops the removals, and a refused or unconfirmed removal or rate-limited/5xx response never stops the ones after it. Checks the viewer’s right on a fresh read first; refuses without rights. Reports exactly the labels that failed, marking those whose answer was lost or a 5xx as unknown so the next read decides; afterwards clears the shared answers about it, reads its thread links again and tells every open panel to read again. Other people see what it writes. Runs only when the person asked, from a PR Cockpit panel; never an agent tool.',
  input: ChangeLabelsInput,
  output: ChangeLabelsOutput,
})
