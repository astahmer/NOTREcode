import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsLinkedThreads } from '../../contracts/pull-request-linked-threads-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

export class PullRequestLinkedThreadsUnreadable extends Schema.TaggedError<PullRequestLinkedThreadsUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestLinkedThreadsUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestLinkedThreads = Effect.fn('pull request linked threads read')(function* (target: PullRequestTarget) {
  const client = yield* KernelClient
  return yield* client.invoke(prCockpitPullRequestsLinkedThreads, target).pipe(
    Effect.mapError(
      error =>
        new PullRequestLinkedThreadsUnreadable({
          message: error._tag === 'PrCockpitThreadLinksUnavailable' ? `${error.message}. ${error.hint}` : explainError(error).text,
        }),
    ),
  )
})
