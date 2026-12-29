import { Effect } from 'effect'
import type { ForgeSummary, ForgeViewerStatus } from '../../contracts/forges-list-contract.ts'
import type { ForgeRegistryShape } from './forge-registry.ts'
import type { ForgeStrategy } from './forge-strategy.ts'

const viewerStatusOf = (strategy: ForgeStrategy): Effect.Effect<ForgeViewerStatus> =>
  strategy.viewer.pipe(
    Effect.map((viewer): ForgeViewerStatus => ({ _tag: 'SignedIn', login: viewer.login })),
    Effect.catchTags({
      ForgeSignInRequired: (error): Effect.Effect<ForgeViewerStatus> =>
        Effect.succeed({ _tag: 'SignInRequired', reason: error.reason, message: error.message, hint: error.hint }),
      ForgeRequestFailed: (error): Effect.Effect<ForgeViewerStatus> => Effect.succeed({ _tag: 'Unavailable', message: error.message }),
    }),
  )

export const listForgeSummaries = (registry: ForgeRegistryShape): Effect.Effect<{ readonly forges: ReadonlyArray<ForgeSummary> }> =>
  Effect.forEach(
    registry.strategies(),
    strategy =>
      Effect.map(viewerStatusOf(strategy), (viewer): ForgeSummary => ({
        host: strategy.host,
        forgeName: strategy.forgeName,
        capabilities: strategy.capabilities,
        viewer,
      })),
    { concurrency: 'unbounded' },
  ).pipe(
    Effect.map(forges => ({ forges })),
    Effect.withSpan('forge summaries list'),
  )
