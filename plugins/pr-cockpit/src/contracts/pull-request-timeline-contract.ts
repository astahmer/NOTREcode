import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestTimeline } from '../domain/pull-request-timeline.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const PullRequestTimelineInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  before: Schema.NullOr(Schema.String),
})
export type PullRequestTimelineInput = typeof PullRequestTimelineInput.Type

export const PullRequestTimelineOutput = Schema.TaggedUnion({
  Found: {
    timeline: PullRequestTimeline,
    fetchedAt: Schema.DateTimeUtcFromString,
  },
  ...pullRequestReadFailures,
})
export type PullRequestTimelineOutput = typeof PullRequestTimelineOutput.Type

export const prCockpitPullRequestsTimeline = defineOperation({
  id: 'prCockpit.pullRequests.timeline',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Commits and events in the timeline of one pull request for the PR Cockpit Pull request panel: the newest 100 events, or the 100 before the cursor given, in the forge’s order, with the commits, force pushes, review requests and their removal or dismissal, labels, draft and ready changes, title and base branch changes, head branch changes, closes, reopens and merges, and whether earlier events remain; or a sign-in, not-found or forge failure outcome. Answers are shared for 60 seconds, or until the pull request is seen to change. Read-only.',
  input: PullRequestTimelineInput,
  output: PullRequestTimelineOutput,
})
