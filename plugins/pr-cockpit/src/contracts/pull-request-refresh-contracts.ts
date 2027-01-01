import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestTarget } from '../domain/pull-request-target.ts'

export const RefetchReason = Schema.Literals(['invalidated', 'pull-request-changed'])
export type RefetchReason = typeof RefetchReason.Type

export const RefetchSignal = Schema.Struct({
  reason: RefetchReason,
  at: Schema.DateTimeUtcFromString,
  pullRequest: Schema.optionalKey(PullRequestTarget),
})
export type RefetchSignal = typeof RefetchSignal.Type

export const PullRequestInvalidateInput = Schema.Struct({
  pullRequest: Schema.optionalKey(PullRequestTarget).annotate({
    description: 'One pull request: only its shared detail and checks are forgotten. Left out: every shared answer.',
  }),
})
export type PullRequestInvalidateInput = typeof PullRequestInvalidateInput.Type

export const prCockpitPullRequestsInvalidate = defineOperation({
  id: 'prCockpit.pullRequests.invalidate',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Clears shared PR Cockpit answers so the next read goes to the forge (every answer, or one pull request’s detail and checks), and tells every open panel to read again (`prCockpit.pullRequests.refetchSignals`): the refresh buttons. Runs only when the person asked.',
  input: PullRequestInvalidateInput,
  output: Schema.Struct({ invalidatedAt: Schema.DateTimeUtcFromString }),
})

export const prCockpitPullRequestsRefetchSignals = defineOperation({
  id: 'prCockpit.pullRequests.refetchSignals',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'Follow when PR Cockpit panels should read again: one signal each time shared answers are invalidated, or a fresh read finds a pull request changed (that pull request named). Emits nothing until then. Read-only.',
  input: Schema.Struct({}),
  output: RefetchSignal,
  onGenerationChange: 'restart',
})
