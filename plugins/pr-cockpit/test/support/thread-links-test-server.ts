import { Context, Effect, Layer } from 'effect'
import type { Scope } from 'effect'
import { layerInMemorySqlClient, testSqlExecutor } from './node-sqlite-sql-client.ts'
import type { RepositoryRef } from '../../src/domain/forge-repository.ts'
import { ForgeRateLimits, layerForgeRateLimits } from '../../src/server/forge/forge-rate-limits.ts'
import type { ForgeRateLimitsShape } from '../../src/server/forge/forge-rate-limits.ts'
import { ForgeRegistry, makeForgeRegistry } from '../../src/server/forge/forge-registry.ts'
import { layerPullRequestActions, PullRequestActions } from '../../src/server/pull-requests/pull-request-actions.ts'
import type { PullRequestActionsShape } from '../../src/server/pull-requests/pull-request-actions.ts'
import { layerPullRequestLabels, PullRequestLabels } from '../../src/server/pull-requests/pull-request-labels.ts'
import type { PullRequestLabelsShape } from '../../src/server/pull-requests/pull-request-labels.ts'
import { layerPullRequestReviews, PullRequestReviews } from '../../src/server/pull-requests/pull-request-reviews.ts'
import type { PullRequestReviewsShape } from '../../src/server/pull-requests/pull-request-reviews.ts'
import { layerPullRequestTextEdits, PullRequestTextEdits } from '../../src/server/pull-requests/pull-request-text-edits.ts'
import type { PullRequestTextEditsShape } from '../../src/server/pull-requests/pull-request-text-edits.ts'
import { layerPullRequestDetails, PullRequestDetails } from '../../src/server/pull-requests/pull-request-details.ts'
import type { PullRequestDetailsShape } from '../../src/server/pull-requests/pull-request-details.ts'
import { layerPullRequestList, PullRequestList } from '../../src/server/pull-requests/pull-request-list.ts'
import type { PullRequestListShape } from '../../src/server/pull-requests/pull-request-list.ts'
import { layerPullRequestThreadStart, PullRequestThreadStart } from '../../src/server/pull-requests/pull-request-thread-start.ts'
import type { PullRequestThreadStartShape } from '../../src/server/pull-requests/pull-request-thread-start.ts'
import { layerRefetchSignals, RefetchSignals } from '../../src/server/pull-requests/refetch-signals.ts'
import type { RefetchSignalsShape } from '../../src/server/pull-requests/refetch-signals.ts'
import { Repositories, RepositoryUnreadable } from '../../src/server/repositories/repositories.ts'
import { layerThreadLinks } from '../../src/server/pr-cockpit-server.ts'
import { ThreadLinkSweep } from '../../src/server/thread-links/thread-link-sweep.ts'
import type { ThreadLinkSweepShape } from '../../src/server/thread-links/thread-link-sweep.ts'
import { ThreadPullRequestBadges } from '../../src/server/thread-links/thread-pull-request-badges.ts'
import type { ThreadPullRequestBadgesShape } from '../../src/server/thread-links/thread-pull-request-badges.ts'
import { ThreadPullRequestLinkStore } from '../../src/server/thread-links/thread-pull-request-link-store.ts'
import type { ThreadPullRequestLinkStoreShape } from '../../src/server/thread-links/thread-pull-request-link-store.ts'
import { ThreadPullRequests } from '../../src/server/thread-links/thread-pull-requests.ts'
import type { ThreadPullRequestsShape } from '../../src/server/thread-links/thread-pull-requests.ts'
import { makeKernelThreadDirectory, ThreadDirectory } from '../../src/server/threads/thread-directory.ts'
import type { InMemoryForgeStrategy } from './in-memory-forge-strategy.ts'
import { makeInMemoryThreadKernel } from './in-memory-thread-kernel.ts'
import type { InMemoryThread, InMemoryThreadKernel } from './in-memory-thread-kernel.ts'

export interface ThreadLinksTestServerOptions {
  readonly threads: ReadonlyArray<InMemoryThread>
  readonly origins: Readonly<Record<string, RepositoryRef>>
  readonly forges: ReadonlyArray<InMemoryForgeStrategy>
}

export interface ThreadLinksTestServer {
  readonly threadPullRequests: ThreadPullRequestsShape
  readonly badges: ThreadPullRequestBadgesShape
  readonly sweep: ThreadLinkSweepShape
  readonly store: ThreadPullRequestLinkStoreShape
  readonly details: PullRequestDetailsShape
  readonly labels: PullRequestLabelsShape
  readonly actions: PullRequestActionsShape
  readonly reviews: PullRequestReviewsShape
  readonly textEdits: PullRequestTextEditsShape
  readonly threadStart: PullRequestThreadStartShape
  readonly pullRequestList: PullRequestListShape
  readonly rateLimits: ForgeRateLimitsShape
  readonly refetchSignals: RefetchSignalsShape
  readonly threadKernel: InMemoryThreadKernel
  readonly provideDirectory: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, ThreadDirectory>>
  readonly writeThreadSnapshotJson: (threadId: string, snapshotJson: string) => Effect.Effect<void, unknown>
}

export const makeThreadLinksTestServer = (options: ThreadLinksTestServerOptions): Effect.Effect<ThreadLinksTestServer, never, Scope.Scope> =>
  Effect.gen(function* () {
    const threadKernel = makeInMemoryThreadKernel(options.threads)
    const directory = makeKernelThreadDirectory(threadKernel.kernel)
    const repositories = Repositories.of({
      originOf: projectPath => {
        const origin = options.origins[projectPath]
        return origin === undefined
          ? Effect.fail(
              new RepositoryUnreadable({ projectPath, reason: 'not-a-repository', message: `Project folder is not a git repository: ${projectPath}` }),
            )
          : Effect.succeed(origin)
      },
    })
    const layerForges = Layer.mergeAll(
      Layer.succeed(ForgeRegistry, makeForgeRegistry(options.forges.map(forge => forge.strategy))),
      Layer.succeed(Repositories, repositories),
      Layer.succeed(ThreadDirectory, directory),
      layerRefetchSignals,
      layerForgeRateLimits,
    )
    const services = yield* Layer.build(
      Layer.mergeAll(layerPullRequestActions, layerPullRequestLabels, layerPullRequestReviews, layerPullRequestTextEdits, layerPullRequestThreadStart).pipe(
        Layer.provideMerge(layerThreadLinks),
        Layer.orDie,
        Layer.provideMerge(layerPullRequestDetails),
        Layer.provideMerge(layerPullRequestList),
        Layer.provideMerge(layerForges),
        Layer.provideMerge(layerInMemorySqlClient),
      ),
    )

    const executeSql = testSqlExecutor(services)
    return {
      threadPullRequests: Context.get(services, ThreadPullRequests),
      badges: Context.get(services, ThreadPullRequestBadges),
      sweep: Context.get(services, ThreadLinkSweep),
      store: Context.get(services, ThreadPullRequestLinkStore),
      details: Context.get(services, PullRequestDetails),
      labels: Context.get(services, PullRequestLabels),
      actions: Context.get(services, PullRequestActions),
      reviews: Context.get(services, PullRequestReviews),
      textEdits: Context.get(services, PullRequestTextEdits),
      threadStart: Context.get(services, PullRequestThreadStart),
      pullRequestList: Context.get(services, PullRequestList),
      rateLimits: Context.get(services, ForgeRateLimits),
      refetchSignals: Context.get(services, RefetchSignals),
      threadKernel,
      provideDirectory: effect => Effect.provideService(effect, ThreadDirectory, directory),
      writeThreadSnapshotJson: (threadId, snapshotJson) =>
        executeSql('UPDATE pr_cockpit_thread_pull_requests SET snapshot = ? WHERE thread_id = ?', [snapshotJson, threadId]),
    }
  })
