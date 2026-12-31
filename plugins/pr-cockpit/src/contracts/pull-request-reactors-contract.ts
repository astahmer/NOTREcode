import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestReactors } from '../domain/pull-request-reactors.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const PullRequestReactorsInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  subjectId: Schema.NullOr(Schema.NonEmptyString),
  signature: Schema.String.annotate({
    description:
      'Content, count and viewerHasReacted signature of the reactions the panel shows; a held answer for other counts or a different you is read past.',
  }),
})
export type PullRequestReactorsInput = typeof PullRequestReactorsInput.Type

export const PullRequestReactorsOutput = Schema.TaggedUnion({
  Found: { reactors: PullRequestReactors },
  ...pullRequestReadFailures,
})
export type PullRequestReactorsOutput = typeof PullRequestReactorsOutput.Type

export const prCockpitPullRequestsReactors = defineOperation({
  id: 'prCockpit.pullRequests.reactors',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Who reacted to one comment of a pull request, or to the pull request itself when subjectId is null, for the PR Cockpit Pull request panel: every reaction with someone in it, its count, and its first 20 names; or a sign-in, not-found, unsupported-host or forge failure outcome. Answers are shared for 60 seconds per reaction count signature, or until the pull request is seen to change. Read-only.',
  input: PullRequestReactorsInput,
  output: PullRequestReactorsOutput,
})
