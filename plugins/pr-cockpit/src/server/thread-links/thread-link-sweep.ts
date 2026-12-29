import { Clock, Context, DateTime, Effect, FiberHandle, Layer, Option, Ref, Schedule, Semaphore, Stream } from 'effect'
import { PrCockpitThreadLinksUnavailable } from '../../contracts/thread-pull-requests-contracts.ts'
import type { ThreadPullRequestBadgesEvent } from '../../contracts/thread-pull-requests-contracts.ts'
import { closedBeforeThreadStarted, preferredBranchPullRequest } from '../../domain/branch-pull-request.ts'
import type { BranchPullRequest } from '../../domain/branch-pull-request.ts'
import { pullRequestTargetKey, pullRequestTargetOf } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { snapshotOfPullRequestDetail } from '../../domain/thread-pull-request-link.ts'
import type { PullRequestSnapshot, ThreadId, ThreadPullRequestLink } from '../../domain/thread-pull-request-link.ts'
import { ForgeRateLimits } from '../forge/forge-rate-limits.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import { forkParentOfLookup } from '../forge/forge-strategy.ts'
import { PullRequestDetails } from '../pull-requests/pull-request-details.ts'
import { Repositories } from '../repositories/repositories.ts'
import { ThreadDirectory } from '../threads/thread-directory.ts'
import type { ThreadSummary } from '../threads/thread-directory.ts'
import { dueSweepWork } from './thread-link-sweep-schedule.ts'
import { ThreadPullRequestBadges } from './thread-pull-request-badges.ts'
import { ThreadPullRequestLinkStore } from './thread-pull-request-link-store.ts'

export interface ThreadLinkSweepShape {
  readonly whileFollowed: <A, E, R>(stream: Stream.Stream<A, E, R>) => Stream.Stream<A, E, R>
  readonly followedBadgeFeed: Stream.Stream<ThreadPullRequestBadgesEvent, PrCockpitThreadLinksUnavailable>
  readonly runPass: Effect.Effect<void>
}

export class ThreadLinkSweep extends Context.Service<ThreadLinkSweep, ThreadLinkSweepShape>()('pr-cockpit/server/thread-links/ThreadLinkSweep') {}

const SWEEP_TICK = '30 seconds'

const SWEEP_CONCURRENCY = 4

const shownFactsOf = (snapshot: PullRequestSnapshot | null): string => (snapshot === null ? '' : JSON.stringify({ ...snapshot, syncedAt: null }))

const makeThreadLinkSweep = Effect.gen(function* () {
  const store = yield* ThreadPullRequestLinkStore
  const badges = yield* ThreadPullRequestBadges
  const directory = yield* ThreadDirectory
  const repositories = yield* Repositories
  const registry = yield* ForgeRegistry
  const details = yield* PullRequestDetails
  const rateLimits = yield* ForgeRateLimits
  const lastBranchLookups = yield* Ref.make<ReadonlyMap<ThreadId, number>>(new Map())
  const warnedBranchLookupFailures = yield* Ref.make<ReadonlyMap<ThreadId, string>>(new Map())

  const refreshSnapshot = Effect.fnUntraced(function* (pullRequest: PullRequestTarget, previous: PullRequestSnapshot | null) {
    if (!(yield* rateLimits.allowsBackgroundRead(pullRequest.host))) {
      return []
    }
    const answer = yield* details.detail(pullRequest)
    if (answer._tag !== 'Found') {
      return []
    }
    const snapshot = snapshotOfPullRequestDetail(answer.detail, answer.fetchedAt)
    const touched = yield* store.saveSnapshot(pullRequest, snapshot)

    return shownFactsOf(previous) === shownFactsOf(snapshot) ? [] : touched
  })

  const findBranchPullRequest = Effect.fnUntraced(function* (thread: ThreadSummary, project: string, branch: string) {
    const origin = yield* Effect.option(repositories.originOf(project))
    if (Option.isNone(origin)) {
      return null
    }
    const strategy = registry.strategyFor(origin.value.host)
    if (Option.isNone(strategy) || !(yield* rateLimits.allowsBackgroundRead(origin.value.host))) {
      return null
    }
    const forkParent = Option.flatMap(yield* Effect.option(strategy.value.lookUpRepository(origin.value)), forkParentOfLookup)
    const lookIn = [origin.value, ...Option.toArray(forkParent)]
    const answers = yield* Effect.forEach(lookIn, repository =>
      Effect.option(strategy.value.pullRequestForBranch({ repository, headRepository: origin.value, headBranch: branch })),
    )
    const candidates: Array<BranchPullRequest> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- rate limit recording and candidate order need answers processed in order
    for (const answer of answers) {
      if (Option.isSome(answer)) {
        yield* rateLimits.record(answer.value.rateLimit)
        candidates.push(...(answer.value.pullRequest === null ? [] : [answer.value.pullRequest]))
      }
    }

    const preferred = preferredBranchPullRequest(candidates)
    return preferred === null || closedBeforeThreadStarted(preferred, thread.createdAtMillis) ? null : preferred
  })

  const lookUpBranch = Effect.fnUntraced(function* (thread: ThreadSummary, links: ReadonlyArray<ThreadPullRequestLink>, nowMillis: number) {
    yield* Ref.update(lastBranchLookups, known => new Map([...known, [thread.id, nowMillis]]))
    const branch = yield* directory.workspaceBranch(thread.id)
    if (Option.isNone(branch) || thread.project === null) {
      return []
    }
    const onBranch = links.some(link => link.threadId === thread.id && link.snapshot?.state === 'open' && link.snapshot.headBranch === branch.value)
    if (onBranch) {
      return []
    }
    const found = yield* findBranchPullRequest(thread, thread.project, branch.value)
    if (found === null) {
      return []
    }
    const pullRequest = pullRequestTargetOf(found.entry)
    const created = yield* store.linkFromBranch({ threadId: thread.id, pullRequest, url: found.entry.url, linkedAt: DateTime.makeUnsafe(nowMillis) })

    return created ? [thread.id, ...(yield* refreshSnapshot(pullRequest, null))] : []
  })

  const warnOncePerBranchLookupFailure = Effect.fnUntraced(function* (thread: ThreadSummary, failure: string) {
    const warned = yield* Ref.getAndUpdate(warnedBranchLookupFailures, known => new Map([...known, [thread.id, failure]]))
    if (warned.get(thread.id) !== failure) {
      yield* Effect.logWarning(`PR Cockpit thread link sweep: branch lookup failed for thread ${thread.id} (${thread.title})`, failure)
    }
  })

  const forgetBranchLookupFailure = (threadId: ThreadId) =>
    Ref.update(warnedBranchLookupFailures, known => new Map([...known].filter(([warnedId]) => warnedId !== threadId)))

  const runPass = Effect.gen(function* () {
    const nowMillis = yield* Clock.currentTimeMillis
    const links = yield* store.listAllLinks
    const threads = yield* directory.listUnarchivedThreads.pipe(
      Effect.tapError(error => Effect.logWarning('PR Cockpit thread link sweep: threads unreadable, no branch lookup this pass', error.message)),
      Effect.orElseSucceed((): ReadonlyArray<ThreadSummary> => []),
    )
    const work = dueSweepWork({ links, threads, lastBranchLookups: yield* Ref.get(lastBranchLookups), nowMillis })
    const previousSnapshots = new Map(links.map(link => [pullRequestTargetKey(link.pullRequest), link.snapshot]))
    const refreshed = yield* Effect.forEach(
      work.snapshotRefreshes,
      pullRequest =>
        refreshSnapshot(pullRequest, previousSnapshots.get(pullRequestTargetKey(pullRequest)) ?? null).pipe(
          Effect.tapError(error => Effect.logWarning('PR Cockpit thread link sweep: fresh read not saved', error.message)),
          Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
        ),
      { concurrency: SWEEP_CONCURRENCY },
    )
    const threadsById = new Map(threads.map(thread => [thread.id, thread]))
    const looked = yield* Effect.forEach(
      work.branchLookups.flatMap(threadId => Option.toArray(Option.fromUndefinedOr(threadsById.get(threadId)))),
      thread =>
        lookUpBranch(thread, links, nowMillis).pipe(
          Effect.tap(() => forgetBranchLookupFailure(thread.id)),
          Effect.tapError(error => warnOncePerBranchLookupFailure(thread, error.message)),
          Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
        ),
      { concurrency: SWEEP_CONCURRENCY },
    )
    yield* badges.announceChanged([...refreshed.flat(), ...looked.flat()])
  }).pipe(
    Effect.tapError(error => Effect.logWarning('PR Cockpit thread link sweep: pass skipped', error.message)),
    Effect.ignore,
    Effect.withSpan('thread link sweep pass'),
  )

  const followers = yield* Ref.make(0)
  const followersLock = yield* Semaphore.make(1)
  const sweepFiber = yield* FiberHandle.make<void, never>()
  const sweepLoop = Effect.asVoid(Effect.repeat(runPass, Schedule.spaced(SWEEP_TICK)))

  const follow = followersLock.withPermits(1)(
    Effect.gen(function* () {
      if ((yield* Ref.getAndUpdate(followers, count => count + 1)) === 0) {
        yield* FiberHandle.run(sweepFiber, sweepLoop, { onlyIfMissing: true })
      }
    }),
  )
  const unfollow = followersLock.withPermits(1)(
    Effect.gen(function* () {
      if ((yield* Ref.updateAndGet(followers, count => count - 1)) === 0) {
        yield* FiberHandle.clear(sweepFiber)
      }
    }),
  )

  const whileFollowed = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
    Stream.unwrap(
      Effect.as(
        Effect.acquireRelease(follow, () => unfollow),
        stream,
      ),
    )

  return ThreadLinkSweep.of({
    whileFollowed,
    followedBadgeFeed: whileFollowed(badges.feed).pipe(
      Stream.mapError(
        error => new PrCockpitThreadLinksUnavailable({ message: error.message, hint: 'See `notre plugins history pr-cockpit`, then reload the page.' }),
      ),
    ),
    runPass,
  })
})

export const layerThreadLinkSweep = Layer.effect(ThreadLinkSweep, makeThreadLinkSweep)
