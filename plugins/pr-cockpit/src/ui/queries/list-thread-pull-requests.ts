import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitThreadsPullRequests, ThreadPullRequestsOutput } from '../../contracts/thread-pull-requests-contracts.ts'
import type { ThreadId } from '../../domain/thread-pull-request-link.ts'

export const ThreadPullRequestsPage = Schema.Struct({
  answer: ThreadPullRequestsOutput,
  receivedAtMillis: Schema.Int,
})
export type ThreadPullRequestsPage = typeof ThreadPullRequestsPage.Type

export class ThreadPullRequestsUnreadable extends Schema.TaggedError<ThreadPullRequestsUnreadable, { readonly brand: unique symbol }>()(
  'ThreadPullRequestsUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readThreadPullRequests = Effect.fn('thread pull requests read')(function* (threadId: ThreadId) {
  const client = yield* KernelClient
  const answer = yield* client.invoke(prCockpitThreadsPullRequests, { threadId }).pipe(
    Effect.mapError(
      error =>
        new ThreadPullRequestsUnreadable({
          message: error._tag === 'PrCockpitThreadLinksUnavailable' ? `${error.message}. ${error.hint}` : explainError(error).text,
        }),
    ),
  )
  const receivedAtMillis = yield* Effect.clockWith(clock => clock.currentTimeMillis)

  return { answer, receivedAtMillis } satisfies ThreadPullRequestsPage
})
