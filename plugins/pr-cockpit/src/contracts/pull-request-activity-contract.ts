import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import {
  PULL_REQUEST_ACTIVITY_DEPTH_MAX,
  PULL_REQUEST_ACTIVITY_DEPTH_MIN,
  PullRequestActivity,
  PullRequestActivityDepth,
  ReviewThreadCommentsPage,
} from '../domain/pull-request-activity.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const PullRequestActivityInput = Schema.Struct({
  ...PullRequestTarget.fields,
  depth: Schema.optionalKey(PullRequestActivityDepth).annotate({
    description: `How many times five pages of comments, submitted reviews and review threads to read, from ${PULL_REQUEST_ACTIVITY_DEPTH_MIN} to ${PULL_REQUEST_ACTIVITY_DEPTH_MAX} (${PULL_REQUEST_ACTIVITY_DEPTH_MIN} when absent). A deeper read continues from the cached answer of the depth before it, reading only the pages that follow.`,
  }),
})
export type PullRequestActivityInput = typeof PullRequestActivityInput.Type

export const PullRequestActivityOutput = Schema.TaggedUnion({
  Found: {
    activity: PullRequestActivity,
    fetchedAt: Schema.DateTimeUtcFromString,
  },
  ...pullRequestReadFailures,
})
export type PullRequestActivityOutput = typeof PullRequestActivityOutput.Type

export const prCockpitPullRequestsActivity = defineOperation({
  id: 'prCockpit.pullRequests.activity',
  kind: 'query',
  exposure: ['ui'],
  description: `The review discussion of one pull request for the PR Cockpit Pull request panel: its comments, submitted reviews, review threads with their place in the diff and their resolved and outdated state, reactions, what the viewer may do in the review, and how many comments, reviews and threads exist in all. Optional depth (${PULL_REQUEST_ACTIVITY_DEPTH_MIN} to ${PULL_REQUEST_ACTIVITY_DEPTH_MAX}, default ${PULL_REQUEST_ACTIVITY_DEPTH_MIN}) reads up to that many times five pages of each kind; a deeper depth continues from the cached answer of the depth before when the head commit did not move, and reads everything up to that depth otherwise. Answers are shared for 60 seconds from the oldest part they hold, or until the pull request is seen to change; cursors stay on the server. Read-only.`,
  input: PullRequestActivityInput,
  output: PullRequestActivityOutput,
})

export const ReviewThreadCommentsInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  threadId: Schema.NonEmptyString,
  cursor: Schema.NonEmptyString,
})
export type ReviewThreadCommentsInput = typeof ReviewThreadCommentsInput.Type

export const ReviewThreadCommentsOutput = Schema.TaggedUnion({
  Found: { page: ReviewThreadCommentsPage },
  ...pullRequestReadFailures,
})
export type ReviewThreadCommentsOutput = typeof ReviewThreadCommentsOutput.Type

export const prCockpitPullRequestsThreadComments = defineOperation({
  id: 'prCockpit.pullRequests.threadComments',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The next comments of one long review thread, after the cursor the PR Cockpit Pull request panel holds; or a sign-in, not-found or forge failure outcome. Read from the forge each time. Read-only.',
  input: ReviewThreadCommentsInput,
  output: ReviewThreadCommentsOutput,
})
