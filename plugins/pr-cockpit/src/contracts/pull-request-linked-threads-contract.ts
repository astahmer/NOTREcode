import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { LinkedThread } from '../domain/thread-pull-request-link.ts'
import { PrCockpitThreadLinksUnavailable } from './thread-pull-requests-contracts.ts'

export const PullRequestLinkedThreadsOutput = Schema.Struct({
  threads: Schema.Array(LinkedThread),
})
export type PullRequestLinkedThreadsOutput = typeof PullRequestLinkedThreadsOutput.Type

export const prCockpitPullRequestsLinkedThreads = defineOperation({
  id: 'prCockpit.pullRequests.linkedThreads',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The NOTREcode threads one pull request is linked to, for the PR Cockpit Pull request panel: each thread’s id and title, most recently linked first; dismissed links and archived or deleted threads left out. Read-only.',
  input: PullRequestTarget,
  output: PullRequestLinkedThreadsOutput,
  error: PrCockpitThreadLinksUnavailable,
})
