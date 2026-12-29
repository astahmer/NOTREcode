import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsDetail, PullRequestDetailOutput } from '../../contracts/pull-request-detail-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

export const PullRequestDetailPage = Schema.Struct({
  answer: PullRequestDetailOutput,
  receivedAtMillis: Schema.Int,
})
export type PullRequestDetailPage = typeof PullRequestDetailPage.Type

export class PullRequestDetailUnreadable extends Schema.TaggedError<PullRequestDetailUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestDetailUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestDetail = Effect.fn('pull request detail read')(function* (target: PullRequestTarget) {
  const client = yield* KernelClient
  const answer = yield* client
    .invoke(prCockpitPullRequestsDetail, target)
    .pipe(Effect.mapError(error => new PullRequestDetailUnreadable({ message: explainError(error).text })))
  const receivedAtMillis = yield* Effect.clockWith(clock => clock.currentTimeMillis)

  return { answer, receivedAtMillis } satisfies PullRequestDetailPage
})
