import { Effect, Option } from 'effect'
import type { PullRequestImageInput, PullRequestImageOutput } from '../../contracts/pull-request-image-contract.ts'
import type { ForgeRegistryShape } from '../forge/forge-registry.ts'
import { pullRequestReadFailureOf, unsupportedHost } from './pull-request-details.ts'

export const readPullRequestImage = Effect.fn('pull request image read')(function* (registry: ForgeRegistryShape, input: PullRequestImageInput) {
  const { pullRequest, text, address } = input
  const strategy = registry.strategyFor(pullRequest.host)
  if (Option.isNone(strategy)) {
    return unsupportedHost(pullRequest.host)
  }
  const read = yield* Effect.result(strategy.value.pullRequestImage(pullRequest, { text, address }))

  const output: PullRequestImageOutput =
    read._tag === 'Failure'
      ? pullRequestReadFailureOf(strategy.value, read.failure)
      : read.success._tag === 'Found'
        ? { _tag: 'Found', ...read.success.image }
        : { _tag: 'Unavailable', reason: read.success.reason }
  return output
})
