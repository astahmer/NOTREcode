import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PrCockpitProjectsUnavailable, PullRequestListProblem } from './pull-request-list-contract.ts'

export const ReviewRequestCountOutput = Schema.Struct({
  count: Schema.Int,
  problems: Schema.Array(PullRequestListProblem),
})
export type ReviewRequestCountOutput = typeof ReviewRequestCountOutput.Type

export const prCockpitReviewRequestCount = defineOperation({
  id: 'prCockpit.pullRequests.reviewRequestCount',
  kind: 'query',
  exposure: ['ui'],
  description:
    "How many open pull requests in the NOTREcode projects' repositories await the viewer's review: the PR Cockpit badge. A background read: it shares the list's 30-second answers and skips a forge whose rate limit is under 10%. Read-only.",
  input: Schema.Struct({}),
  output: ReviewRequestCountOutput,
  error: PrCockpitProjectsUnavailable,
})
