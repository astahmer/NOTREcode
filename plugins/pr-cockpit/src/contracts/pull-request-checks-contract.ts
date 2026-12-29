import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestChecks } from '../domain/pull-request-checks.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const PullRequestChecksOutput = Schema.TaggedUnion({
  Found: {
    checks: PullRequestChecks,
    fetchedAt: Schema.DateTimeUtcFromString,
  },
  ...pullRequestReadFailures,
})
export type PullRequestChecksOutput = typeof PullRequestChecksOutput.Type

export const prCockpitPullRequestsChecks = defineOperation({
  id: 'prCockpit.pullRequests.checks',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Every check (CI job or commit status) on one pull request’s head commit for the PR Cockpit Pull request panel: name, status, required flag, details link and times, with their rollup; or a sign-in, not-found or forge failure outcome. Answers are shared for 15 seconds. Read-only.',
  input: PullRequestTarget,
  output: PullRequestChecksOutput,
})
