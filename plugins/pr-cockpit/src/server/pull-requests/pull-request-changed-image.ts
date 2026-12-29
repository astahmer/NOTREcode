import { Effect, Option } from 'effect'
import type { PullRequestChangedImageInput, PullRequestChangedImageOutput } from '../../contracts/pull-request-image-contract.ts'
import type { ForgeRegistryShape } from '../forge/forge-registry.ts'
import { pullRequestReadFailureOf, unsupportedHost } from './pull-request-details.ts'

export const readPullRequestChangedImage = Effect.fn('pull request changed image read')(function* (
  registry: ForgeRegistryShape,
  input: PullRequestChangedImageInput,
) {
  const { pullRequest, shownDiff, path, previousPath, status } = input
  const strategy = registry.strategyFor(pullRequest.host)
  if (Option.isNone(strategy)) {
    return unsupportedHost(pullRequest.host)
  }
  const read = yield* Effect.result(strategy.value.pullRequestChangedImage(pullRequest, { shownDiff, path, previousPath, status }))

  const output: PullRequestChangedImageOutput =
    read._tag === 'Failure' ? pullRequestReadFailureOf(strategy.value, read.failure) : { _tag: 'Found', before: read.success.before, after: read.success.after }
  return output
})
