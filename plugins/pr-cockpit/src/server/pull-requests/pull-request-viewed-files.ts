import { Context, DateTime, Effect, Layer, Option } from 'effect'
import type {
  PullRequestFileViewedOutput,
  PullRequestViewedFilesOutput,
  SetPullRequestFileViewedInput,
} from '../../contracts/pull-request-viewed-files-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import { pullRequestReadFailureOf, unsupportedHost } from './pull-request-details.ts'

export interface PullRequestViewedFilesShape {
  readonly viewedFiles: (input: PullRequestTarget & { readonly after?: string | null }) => Effect.Effect<PullRequestViewedFilesOutput>
  readonly setFileViewed: (input: SetPullRequestFileViewedInput) => Effect.Effect<PullRequestFileViewedOutput>
}

export class PullRequestViewedFiles extends Context.Service<PullRequestViewedFiles, PullRequestViewedFilesShape>()(
  'pr-cockpit/server/pull-requests/PullRequestViewedFiles',
) {}

export const makePullRequestViewedFiles: Effect.Effect<PullRequestViewedFilesShape, never, ForgeRegistry> = Effect.gen(function* () {
  const registry = yield* ForgeRegistry

  const viewedFiles = Effect.fn('pull request viewed files read')(function* ({
    after,
    ...pullRequest
  }: PullRequestTarget & { readonly after?: string | null }) {
    const strategy = registry.strategyFor(pullRequest.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(pullRequest.host)
    }
    const read = yield* Effect.result(strategy.value.pullRequestViewedFiles(pullRequest, after === undefined ? undefined : { after }))
    if (read._tag === 'Failure') {
      return pullRequestReadFailureOf(strategy.value, read.failure)
    }
    const output: PullRequestViewedFilesOutput = { _tag: 'Found', viewedFiles: read.success, fetchedAt: yield* DateTime.now }

    return output
  })

  const setFileViewed = Effect.fn('pull request file viewed set')(function* ({ pullRequest, path, viewed, expectedHeadSha }: SetPullRequestFileViewedInput) {
    const strategy = registry.strategyFor(pullRequest.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(pullRequest.host)
    }
    const result = yield* Effect.result(strategy.value.setPullRequestFileViewed(pullRequest, { path, viewed, expectedHeadSha }))

    const output: PullRequestFileViewedOutput = result._tag === 'Failure' ? pullRequestReadFailureOf(strategy.value, result.failure) : result.success
    return output
  })

  return PullRequestViewedFiles.of({ viewedFiles, setFileViewed })
})

export const layerPullRequestViewedFiles = Layer.effect(PullRequestViewedFiles, makePullRequestViewedFiles)
