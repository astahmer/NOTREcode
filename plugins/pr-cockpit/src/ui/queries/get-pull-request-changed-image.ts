import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsChangedImage } from '../../contracts/pull-request-image-contract.ts'
import type { PullRequestChangedImageInput, PullRequestChangedImageOutput } from '../../contracts/pull-request-image-contract.ts'

class PullRequestChangedImageUnreadable extends Schema.TaggedError<PullRequestChangedImageUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestChangedImageUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestChangedImage = Effect.fn('pull request changed image read')(function* (input: PullRequestChangedImageInput) {
  const client = yield* KernelClient
  const answer: PullRequestChangedImageOutput = yield* client
    .invoke(prCockpitPullRequestsChangedImage, input)
    .pipe(Effect.mapError(error => new PullRequestChangedImageUnreadable({ message: explainError(error).text })))

  return answer
})
