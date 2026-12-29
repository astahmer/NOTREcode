import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsFileDiff } from '../../contracts/pull-request-file-diff-contract.ts'
import type { PullRequestFileDiffInput, PullRequestFileDiffOutput } from '../../contracts/pull-request-file-diff-contract.ts'

class PullRequestFileDiffUnreadable extends Schema.TaggedError<PullRequestFileDiffUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestFileDiffUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestFileDiff = Effect.fn('pull request file diff read')(function* (input: PullRequestFileDiffInput) {
  const client = yield* KernelClient
  const answer: PullRequestFileDiffOutput = yield* client
    .invoke(prCockpitPullRequestsFileDiff, input)
    .pipe(Effect.mapError(error => new PullRequestFileDiffUnreadable({ message: explainError(error).text })))

  return answer
})
