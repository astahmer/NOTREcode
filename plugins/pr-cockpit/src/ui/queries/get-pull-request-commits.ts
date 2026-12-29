import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsCommits } from '../../contracts/pull-request-commits-contract.ts'
import type { PullRequestCommitsOutput } from '../../contracts/pull-request-commits-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

class PullRequestCommitsUnreadable extends Schema.TaggedError<PullRequestCommitsUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestCommitsUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestCommits = Effect.fn('pull request commits read')(function* (target: PullRequestTarget) {
  const client = yield* KernelClient
  const answer: PullRequestCommitsOutput = yield* client
    .invoke(prCockpitPullRequestsCommits, target)
    .pipe(Effect.mapError(error => new PullRequestCommitsUnreadable({ message: explainError(error).text })))

  return answer
})
