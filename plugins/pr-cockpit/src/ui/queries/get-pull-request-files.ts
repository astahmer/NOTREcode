import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsFiles } from '../../contracts/pull-request-files-contract.ts'
import type { PullRequestFilesOutput } from '../../contracts/pull-request-files-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'

export class PullRequestFilesUnreadable extends Schema.TaggedError<PullRequestFilesUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestFilesUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestFiles = Effect.fn('pull request files read')(function* (target: PullRequestTarget, page?: number, expectedHeadSha?: string) {
  const client = yield* KernelClient
  const input = page === undefined ? target : { ...target, page, ...(expectedHeadSha === undefined ? null : { expectedHeadSha }) }
  const answer: PullRequestFilesOutput = yield* client
    .invoke(prCockpitPullRequestsFiles, input)
    .pipe(Effect.mapError(error => new PullRequestFilesUnreadable({ message: explainError(error).text })))

  return answer
})
