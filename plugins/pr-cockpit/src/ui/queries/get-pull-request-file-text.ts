import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsFileText } from '../../contracts/pull-request-file-text-contract.ts'
import type { PullRequestFileTextInput, PullRequestFileTextOutput } from '../../contracts/pull-request-file-text-contract.ts'

class PullRequestFileTextUnreadable extends Schema.TaggedError<PullRequestFileTextUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestFileTextUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestFileText = Effect.fn('pull request file text read')(function* (input: PullRequestFileTextInput) {
  const client = yield* KernelClient
  const answer: PullRequestFileTextOutput = yield* client
    .invoke(prCockpitPullRequestsFileText, input)
    .pipe(Effect.mapError(error => new PullRequestFileTextUnreadable({ message: explainError(error).text })))

  return answer
})
