import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsViewedFiles } from '../../contracts/pull-request-viewed-files-contract.ts'
import type { PullRequestViewedFilesOutput } from '../../contracts/pull-request-viewed-files-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

class PullRequestViewedFilesUnreadable extends Schema.TaggedError<PullRequestViewedFilesUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestViewedFilesUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestViewedFiles = Effect.fn('pull request viewed files read')(function* (
  target: PullRequestTarget,
  afterWrite: number,
  after?: string | null,
) {
  const client = yield* KernelClient
  const answer: PullRequestViewedFilesOutput = yield* client
    .invoke(prCockpitPullRequestsViewedFiles, { ...target, afterWrite, ...(after === undefined ? null : { after }) })
    .pipe(Effect.mapError(error => new PullRequestViewedFilesUnreadable({ message: explainError(error).text })))

  return answer
})
