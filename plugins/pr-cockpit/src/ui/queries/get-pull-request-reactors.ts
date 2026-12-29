import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsReactors } from '../../contracts/pull-request-reactors-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

class PullRequestReactorsUnreadable extends Schema.TaggedError<PullRequestReactorsUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestReactorsUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestReactors = Effect.fn('pull request reactors read')(function* (
  pullRequest: PullRequestTarget,
  subjectId: string | null,
  signature: string,
) {
  const client = yield* KernelClient
  return yield* client
    .invoke(prCockpitPullRequestsReactors, { pullRequest, subjectId, signature })
    .pipe(Effect.mapError(error => new PullRequestReactorsUnreadable({ message: explainError(error).text })))
})
