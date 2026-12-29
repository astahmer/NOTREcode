import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsActivity, PullRequestActivityOutput } from '../../contracts/pull-request-activity-contract.ts'
import type { PullRequestActivityInput } from '../../contracts/pull-request-activity-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

export const PullRequestActivityPage = Schema.Struct({ answer: PullRequestActivityOutput, receivedAtMillis: Schema.Int })
export type PullRequestActivityPage = typeof PullRequestActivityPage.Type

export class PullRequestActivityUnreadable extends Schema.TaggedError<PullRequestActivityUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestActivityUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestActivity = Effect.fn('pull request activity read')(function* (target: PullRequestTarget & { readonly depth?: number }) {
  const client = yield* KernelClient
  const input: PullRequestActivityInput =
    target.depth === undefined
      ? { host: target.host, repository: target.repository, number: target.number }
      : { host: target.host, repository: target.repository, number: target.number, depth: target.depth }
  const answer = yield* client
    .invoke(prCockpitPullRequestsActivity, input)
    .pipe(Effect.mapError(error => new PullRequestActivityUnreadable({ message: explainError(error).text })))
  const receivedAtMillis = yield* Effect.clockWith(clock => clock.currentTimeMillis)

  return { answer, receivedAtMillis } satisfies PullRequestActivityPage
})
