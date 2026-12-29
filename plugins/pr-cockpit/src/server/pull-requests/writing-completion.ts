import { Effect, Option } from 'effect'
import type { WritingCompletionInput, WritingCompletionOutput } from '../../contracts/writing-completion-contract.ts'
import type { ForgeRegistryShape } from '../forge/forge-registry.ts'
import { pullRequestReadFailureOf, unsupportedHost } from './pull-request-details.ts'

export const readWritingCompletion = Effect.fn('writing completion read')(function* (registry: ForgeRegistryShape, input: WritingCompletionInput) {
  const { pullRequest, kind, search } = input
  const strategy = registry.strategyFor(pullRequest.host)
  if (Option.isNone(strategy)) {
    return unsupportedHost(pullRequest.host)
  }
  const read = yield* Effect.result(strategy.value.writingCompletion(pullRequest, { kind, search }))

  const output: WritingCompletionOutput =
    read._tag === 'Failure' ? pullRequestReadFailureOf(strategy.value, read.failure) : { _tag: 'Found', completion: read.success }
  return output
})
