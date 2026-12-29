import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsChecks, PullRequestChecksOutput } from '../../contracts/pull-request-checks-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

export const PullRequestChecksPage = Schema.Struct({
  answer: PullRequestChecksOutput,
  receivedAtMillis: Schema.Int,
})
export type PullRequestChecksPage = typeof PullRequestChecksPage.Type

export class PullRequestChecksUnreadable extends Schema.TaggedError<PullRequestChecksUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestChecksUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

const checksStillMoving = (page: PullRequestChecksPage): boolean =>
  page.answer._tag === 'Found' &&
  (page.answer.checks.checks.length === 0 || page.answer.checks.checks.some(check => check.status === 'pending' || check.status === 'action-required'))

export const pullRequestChecksReadAgainMillis = (last: PullRequestChecksPage | null): number => (last !== null && checksStillMoving(last) ? 45_000 : 60_000)

export const readPullRequestChecks = Effect.fn('pull request checks read')(function* (target: PullRequestTarget) {
  const client = yield* KernelClient
  const answer = yield* client
    .invoke(prCockpitPullRequestsChecks, target)
    .pipe(Effect.mapError(error => new PullRequestChecksUnreadable({ message: explainError(error).text })))
  const receivedAtMillis = yield* Effect.clockWith(clock => clock.currentTimeMillis)

  return { answer, receivedAtMillis } satisfies PullRequestChecksPage
})
