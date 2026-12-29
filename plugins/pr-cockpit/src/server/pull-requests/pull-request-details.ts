import { Cache, Context, DateTime, Duration, Effect, Exit, Layer, Match, Option, Ref } from 'effect'
import type { PullRequestActivityOutput } from '../../contracts/pull-request-activity-contract.ts'
import type { PullRequestChecksOutput } from '../../contracts/pull-request-checks-contract.ts'
import type { PullRequestCommitFilesInput, PullRequestCommitFilesOutput, PullRequestCommitsOutput } from '../../contracts/pull-request-commits-contract.ts'
import type { PullRequestDetailOutput } from '../../contracts/pull-request-detail-contract.ts'
import type { PullRequestFilesInput, PullRequestFilesOutput } from '../../contracts/pull-request-files-contract.ts'
import type { PullRequestReactorsInput, PullRequestReactorsOutput } from '../../contracts/pull-request-reactors-contract.ts'
import type { PullRequestTimelineInput, PullRequestTimelineOutput } from '../../contracts/pull-request-timeline-contract.ts'
import type { RefetchSignal } from '../../contracts/pull-request-refresh-contracts.ts'
import type { ForgeHost } from '../../domain/forge-repository.ts'
import type { PullRequestChecks } from '../../domain/pull-request-checks.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import type { ForgeError, ForgePullRequestNotFound, ForgeStrategy, PullRequestActivityCursors } from '../forge/forge-strategy.ts'
import { PullRequestList } from './pull-request-list.ts'
import { RefetchSignals } from './refetch-signals.ts'

const DETAIL_TIME_TO_LIVE = Duration.seconds(60)
const MERGED_DETAIL_TIME_TO_LIVE = Duration.minutes(10)
const CHECKS_TIME_TO_LIVE = Duration.seconds(15)
const FILES_TIME_TO_LIVE = Duration.seconds(60)
const COMMITS_TIME_TO_LIVE = Duration.seconds(60)
const TIMELINE_TIME_TO_LIVE = Duration.seconds(60)
const COMMIT_FILES_TIME_TO_LIVE = Duration.seconds(60)
const ACTIVITY_TIME_TO_LIVE = Duration.seconds(60)
const ACTIVITY_TIME_TO_LIVE_MILLIS = Duration.toMillis(ACTIVITY_TIME_TO_LIVE)
const REACTORS_TIME_TO_LIVE = Duration.seconds(60)

const caseFoldedTarget = (target: PullRequestTarget): PullRequestTarget => ({
  host: target.host,
  repository: target.repository.toLowerCase(),
  number: target.number,
})

interface CommitFilesKey {
  readonly pullRequest: PullRequestTarget
  readonly sha: string
  readonly page?: number
}

const commitFilesKeyOf = (pullRequest: PullRequestTarget, sha: string, page?: number): CommitFilesKey => ({
  pullRequest: caseFoldedTarget(pullRequest),
  sha,
  ...(page === undefined ? null : { page }),
})

interface FilesKey {
  readonly pullRequest: PullRequestTarget
  readonly page?: number
  readonly expectedHeadSha?: string
}

const filesKeyOf = (input: PullRequestFilesInput): FilesKey => ({
  pullRequest: caseFoldedTarget(input),
  ...(input.page === undefined ? null : { page: input.page }),
  ...(input.expectedHeadSha === undefined ? null : { expectedHeadSha: input.expectedHeadSha }),
})

interface TimelineKey {
  readonly pullRequest: PullRequestTarget
  readonly before: string | null
}

const timelineKeyOf = (pullRequest: PullRequestTarget, before: string | null): TimelineKey => ({
  pullRequest: caseFoldedTarget(pullRequest),
  before,
})

interface ActivityCacheKey {
  readonly pullRequest: PullRequestTarget
  readonly depth: number
}

interface FoundActivityCache {
  readonly _tag: 'Found'
  readonly output: Extract<PullRequestActivityOutput, { readonly _tag: 'Found' }>
  readonly cursors: PullRequestActivityCursors
  readonly remainingMillis: number
}

interface OtherActivityCache {
  readonly _tag: 'Other'
  readonly output: Exclude<PullRequestActivityOutput, { readonly _tag: 'Found' }>
  readonly remainingMillis: 0
}

type ActivityCacheEntry = FoundActivityCache | OtherActivityCache

const activityCacheKeyOf = (target: PullRequestTarget, depth: number): ActivityCacheKey => ({
  pullRequest: caseFoldedTarget(target),
  depth,
})

interface ReactorsKey {
  readonly pullRequest: PullRequestTarget
  readonly subjectId: string | null
  readonly signature: string
}

const reactorsKeyOf = (pullRequest: PullRequestTarget, subjectId: string | null, signature: string): ReactorsKey => ({
  pullRequest: caseFoldedTarget(pullRequest),
  subjectId,
  signature,
})
export type PullRequestReadFailure = Exclude<PullRequestDetailOutput, { readonly _tag: 'Found' }>

export const pullRequestReadFailureOf = (strategy: ForgeStrategy, error: ForgeError | ForgePullRequestNotFound): PullRequestReadFailure =>
  Match.valueTags(error, {
    ForgeSignInRequired: error =>
      ({
        _tag: 'SignInRequired',
        host: error.host,
        forgeName: strategy.forgeName,
        reason: error.reason,
        message: error.message,
        hint: error.hint,
      }) satisfies PullRequestReadFailure,
    ForgePullRequestNotFound: error => ({ _tag: 'NotFound', message: error.message }) satisfies PullRequestReadFailure,
    ForgeRequestFailed: error =>
      ({ _tag: 'ForgeRequestFailed', host: error.host, forgeName: strategy.forgeName, message: error.message }) satisfies PullRequestReadFailure,
  })

export const unsupportedHost = (host: ForgeHost): Extract<PullRequestReadFailure, { readonly _tag: 'UnsupportedHost' }> => ({
  _tag: 'UnsupportedHost',
  host,
  message: `No forge PR Cockpit knows serves ${host}`,
})

const listFactsOfDetail = (detail: PullRequestDetail): string =>
  JSON.stringify([
    detail.title,
    detail.state,
    detail.isDraft,
    detail.mergeability,
    detail.reviewDecision,
    detail.checksState,
    detail.headSha,
    detail.updatedAt.epochMilliseconds,
  ])

const listFactsOfChecks = (checks: PullRequestChecks): string => JSON.stringify([checks.headSha, checks.rollup])

export interface PullRequestDetailsShape {
  readonly detail: (target: PullRequestTarget) => Effect.Effect<PullRequestDetailOutput>
  readonly readFreshDetail: (target: PullRequestTarget) => Effect.Effect<PullRequestDetailOutput>
  readonly checks: (target: PullRequestTarget) => Effect.Effect<PullRequestChecksOutput>
  readonly files: (input: PullRequestFilesInput) => Effect.Effect<PullRequestFilesOutput>
  readonly commits: (target: PullRequestTarget) => Effect.Effect<PullRequestCommitsOutput>
  readonly timeline: (input: PullRequestTimelineInput) => Effect.Effect<PullRequestTimelineOutput>
  readonly commitFiles: (input: PullRequestCommitFilesInput) => Effect.Effect<PullRequestCommitFilesOutput>
  readonly activity: (input: PullRequestTarget & { readonly depth?: number }) => Effect.Effect<PullRequestActivityOutput>
  readonly reactors: (input: PullRequestReactorsInput) => Effect.Effect<PullRequestReactorsOutput>
  readonly invalidate: (target: Option.Option<PullRequestTarget>) => Effect.Effect<{ readonly invalidatedAt: DateTime.Utc }>
}

export class PullRequestDetails extends Context.Service<PullRequestDetails, PullRequestDetailsShape>()('pr-cockpit/server/pull-requests/PullRequestDetails') {}

export const makePullRequestDetails: Effect.Effect<PullRequestDetailsShape, never, ForgeRegistry | RefetchSignals | PullRequestList> = Effect.gen(function* () {
  const registry = yield* ForgeRegistry
  const refetchSignals = yield* RefetchSignals
  const pullRequestList = yield* PullRequestList
  const lastListFacts = yield* Ref.make<ReadonlyMap<string, string>>(new Map())
  const knownBaseBranches = yield* Ref.make<ReadonlyMap<string, string>>(new Map())

  const readFiles = Effect.fn('pull request details files read')(function* ({ pullRequest, page, expectedHeadSha }: FilesKey) {
    const strategy = registry.strategyFor(pullRequest.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(pullRequest.host)
    }
    const request = page === undefined ? undefined : { page, ...(expectedHeadSha === undefined ? null : { expectedHeadSha }) }
    const read = yield* Effect.result(strategy.value.pullRequestFiles(pullRequest, request))
    if (read._tag === 'Failure') {
      return pullRequestReadFailureOf(strategy.value, read.failure)
    }
    const fetchedAt = yield* DateTime.now

    if (page !== undefined && expectedHeadSha !== undefined && read.success.headSha !== expectedHeadSha) {
      const moved: PullRequestFilesOutput = { _tag: 'HeadMoved', headSha: read.success.headSha ?? '', fetchedAt }
      return moved
    }
    const found: PullRequestFilesOutput = { _tag: 'Found', files: read.success, fetchedAt }
    return found
  })

  // An answer holds up to 4 million characters of patches, so few are kept.
  const files = yield* Cache.makeWith(readFiles, {
    capacity: 20,
    timeToLive: exit => (Exit.isSuccess(exit) && exit.value._tag === 'Found' ? FILES_TIME_TO_LIVE : Duration.zero),
  })

  const readCommits = Effect.fn('pull request details commits read')(function* (target: PullRequestTarget) {
    const strategy = registry.strategyFor(target.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(target.host)
    }
    const read = yield* Effect.result(strategy.value.pullRequestCommits(target))
    if (read._tag === 'Failure') {
      return pullRequestReadFailureOf(strategy.value, read.failure)
    }
    const found: PullRequestCommitsOutput = { _tag: 'Found', commits: read.success, fetchedAt: yield* DateTime.now }

    return found
  })

  const commits = yield* Cache.makeWith(readCommits, {
    capacity: 20,
    timeToLive: exit => (Exit.isSuccess(exit) && exit.value._tag === 'Found' ? COMMITS_TIME_TO_LIVE : Duration.zero),
  })

  const readTimeline = Effect.fn('pull request details timeline read')(function* ({ pullRequest, before }: TimelineKey) {
    const strategy = registry.strategyFor(pullRequest.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(pullRequest.host)
    }
    const read = yield* Effect.result(strategy.value.pullRequestTimeline(pullRequest, before))
    if (read._tag === 'Failure') {
      return pullRequestReadFailureOf(strategy.value, read.failure)
    }
    const found: PullRequestTimelineOutput = { _tag: 'Found', timeline: read.success, fetchedAt: yield* DateTime.now }

    return found
  })

  const timelines = yield* Cache.makeWith(readTimeline, {
    capacity: 50,
    timeToLive: exit => (Exit.isSuccess(exit) && exit.value._tag === 'Found' ? TIMELINE_TIME_TO_LIVE : Duration.zero),
  })

  const readCommitFiles = Effect.fn('pull request details commit files read')(function* ({ pullRequest, sha, page }: CommitFilesKey) {
    const strategy = registry.strategyFor(pullRequest.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(pullRequest.host)
    }
    const request = page === undefined ? undefined : { page }
    const read = yield* Effect.result(strategy.value.pullRequestCommitFiles(pullRequest, sha, request))
    if (read._tag === 'Failure') {
      return read.failure._tag === 'ForgeCommitNotFound'
        ? ({ _tag: 'CommitNotFound', message: read.failure.message } satisfies PullRequestCommitFilesOutput)
        : pullRequestReadFailureOf(strategy.value, read.failure)
    }
    const found: PullRequestCommitFilesOutput = { _tag: 'Found', commitFiles: read.success, fetchedAt: yield* DateTime.now }

    return found
  })

  const commitFiles = yield* Cache.makeWith(readCommitFiles, {
    capacity: 10,
    timeToLive: exit => (Exit.isSuccess(exit) && exit.value._tag === 'Found' ? COMMIT_FILES_TIME_TO_LIVE : Duration.zero),
  })

  const readActivity: (key: ActivityCacheKey) => Effect.Effect<ActivityCacheEntry> = Effect.fn('pull request details activity read')(function* ({
    pullRequest,
    depth,
  }: ActivityCacheKey) {
    const strategy = registry.strategyFor(pullRequest.host)
    if (Option.isNone(strategy)) {
      return { _tag: 'Other', output: unsupportedHost(pullRequest.host), remainingMillis: 0 } satisfies ActivityCacheEntry
    }
    const readFresh = () =>
      Effect.gen(function* () {
        const read = yield* Effect.result(strategy.value.pullRequestActivity(pullRequest, { depth }))
        if (read._tag === 'Failure') {
          return { _tag: 'Other', output: pullRequestReadFailureOf(strategy.value, read.failure), remainingMillis: 0 } satisfies ActivityCacheEntry
        }
        const now = yield* DateTime.now

        const output: Extract<PullRequestActivityOutput, { readonly _tag: 'Found' }> = {
          _tag: 'Found',
          activity: read.success.activity,
          fetchedAt: now,
        }
        return { _tag: 'Found', output, cursors: read.success.cursors, remainingMillis: ACTIVITY_TIME_TO_LIVE_MILLIS } satisfies ActivityCacheEntry
      })
    let previous: FoundActivityCache | null = null
    if (depth > 1) {
      const prior = yield* Cache.getOption(activities, activityCacheKeyOf(pullRequest, depth - 1))
      if (Option.isSome(prior) && prior.value._tag === 'Found') {
        const elapsed = (yield* DateTime.now).epochMilliseconds - prior.value.output.fetchedAt.epochMilliseconds
        if (elapsed < ACTIVITY_TIME_TO_LIVE_MILLIS) {
          previous = prior.value
        }
      }
    }
    if (previous === null) {
      return yield* readFresh()
    }
    const read = yield* Effect.result(
      strategy.value.pullRequestActivity(pullRequest, {
        depth,
        from: { depth: depth - 1, activity: previous.output.activity, cursors: previous.cursors },
      }),
    )
    if (read._tag === 'Failure') {
      return { _tag: 'Other', output: pullRequestReadFailureOf(strategy.value, read.failure), remainingMillis: 0 } satisfies ActivityCacheEntry
    }
    const now = yield* DateTime.now
    if (!read.success.continued) {
      const output: Extract<PullRequestActivityOutput, { readonly _tag: 'Found' }> = {
        _tag: 'Found',
        activity: read.success.activity,
        fetchedAt: now,
      }
      return { _tag: 'Found', output, cursors: read.success.cursors, remainingMillis: ACTIVITY_TIME_TO_LIVE_MILLIS } satisfies ActivityCacheEntry
    }
    const fetchedAt = previous.output.fetchedAt
    const remainingMillis = ACTIVITY_TIME_TO_LIVE_MILLIS - (now.epochMilliseconds - fetchedAt.epochMilliseconds)
    if (remainingMillis <= 0) {
      return yield* readFresh()
    }

    const output: Extract<PullRequestActivityOutput, { readonly _tag: 'Found' }> = {
      _tag: 'Found',
      activity: read.success.activity,
      fetchedAt,
    }
    return { _tag: 'Found', output, cursors: read.success.cursors, remainingMillis } satisfies ActivityCacheEntry
  })

  const activities: Cache.Cache<ActivityCacheKey, ActivityCacheEntry> = yield* Cache.makeWith(readActivity, {
    capacity: 50,
    timeToLive: exit => (Exit.isSuccess(exit) && exit.value._tag === 'Found' ? Duration.millis(exit.value.remainingMillis) : Duration.zero),
  })

  const forgetActivity = (pullRequest: PullRequestTarget) =>
    Effect.gen(function* () {
      const wanted = pullRequestTargetKey(pullRequest)
      const keys = [...(yield* Cache.keys(activities))]
      yield* Effect.forEach(
        keys.filter(key => pullRequestTargetKey(key.pullRequest) === wanted),
        key => Cache.invalidate(activities, key),
        { discard: true },
      )
    })

  const readReactors = Effect.fn('pull request details reactors read')(function* ({ pullRequest, subjectId }: ReactorsKey) {
    const strategy = registry.strategyFor(pullRequest.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(pullRequest.host)
    }
    const read = yield* Effect.result(strategy.value.pullRequestReactors(pullRequest, subjectId))

    if (read._tag === 'Failure') {
      return pullRequestReadFailureOf(strategy.value, read.failure)
    }
    const found: PullRequestReactorsOutput = { _tag: 'Found', reactors: read.success }
    return found
  })

  const reactors = yield* Cache.makeWith(readReactors, {
    capacity: 200,
    timeToLive: exit => (Exit.isSuccess(exit) && exit.value._tag === 'Found' ? REACTORS_TIME_TO_LIVE : Duration.zero),
  })

  const forgetReactors = (pullRequest: PullRequestTarget) =>
    Effect.gen(function* () {
      const wanted = pullRequestTargetKey(pullRequest)
      const keys = [...(yield* Cache.keys(reactors))]
      yield* Effect.forEach(
        keys.filter(key => pullRequestTargetKey(key.pullRequest) === wanted),
        key => Cache.invalidate(reactors, key),
        { discard: true },
      )
    })
  const noteListFacts = Effect.fnUntraced(function* (factsKey: string, target: PullRequestTarget, facts: string) {
    const previous = (yield* Ref.get(lastListFacts)).get(factsKey)
    yield* Ref.update(lastListFacts, known => new Map([...known, [factsKey, facts]]))
    if (previous !== undefined && previous !== facts) {
      yield* forgetFiles(target)
      yield* Cache.invalidate(commits, caseFoldedTarget(target))
      yield* forgetTimeline(target)
      yield* forgetActivity(target)
      yield* forgetReactors(target)
      yield* pullRequestList.forgetAnswers
      const signal: RefetchSignal = { reason: 'pull-request-changed', at: yield* DateTime.now, pullRequest: target }
      yield* refetchSignals.publish(signal)
    }
  })

  const readDetail = Effect.fn('pull request details read')(function* (target: PullRequestTarget) {
    const strategy = registry.strategyFor(target.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(target.host)
    }
    const read = yield* Effect.result(strategy.value.pullRequestDetail(target))
    if (read._tag === 'Failure') {
      return pullRequestReadFailureOf(strategy.value, read.failure)
    }
    const baseKey = pullRequestTargetKey(target)
    const nextBase = read.success.baseBranch
    const knownBases = yield* Ref.get(knownBaseBranches)
    const previousBase = knownBases.get(baseKey)
    yield* Ref.set(knownBaseBranches, new Map([...knownBases, [baseKey, nextBase]]))
    if (previousBase !== undefined && previousBase !== nextBase) {
      yield* forgetFiles(target)
    }
    yield* noteListFacts(`detail:${pullRequestTargetKey(target)}`, target, listFactsOfDetail(read.success))
    const found: PullRequestDetailOutput = {
      _tag: 'Found',
      detail: read.success,
      forgeName: strategy.value.forgeName,
      capabilities: strategy.value.capabilities,
      fetchedAt: yield* DateTime.now,
    }

    return found
  })

  const readChecks = Effect.fn('pull request details checks read')(function* (target: PullRequestTarget) {
    const strategy = registry.strategyFor(target.host)
    if (Option.isNone(strategy)) {
      return unsupportedHost(target.host)
    }
    const read = yield* Effect.result(strategy.value.pullRequestChecks(target))
    if (read._tag === 'Failure') {
      return pullRequestReadFailureOf(strategy.value, read.failure)
    }
    yield* noteListFacts(`checks:${pullRequestTargetKey(target)}`, target, listFactsOfChecks(read.success))
    const found: PullRequestChecksOutput = { _tag: 'Found', checks: read.success, fetchedAt: yield* DateTime.now }

    return found
  })

  const details = yield* Cache.makeWith(readDetail, {
    capacity: 200,
    timeToLive: exit =>
      Exit.isSuccess(exit) && exit.value._tag === 'Found'
        ? exit.value.detail.state === 'merged'
          ? MERGED_DETAIL_TIME_TO_LIVE
          : DETAIL_TIME_TO_LIVE
        : Duration.zero,
  })
  const checks = yield* Cache.makeWith(readChecks, {
    capacity: 200,
    timeToLive: exit => (Exit.isSuccess(exit) && exit.value._tag === 'Found' ? CHECKS_TIME_TO_LIVE : Duration.zero),
  })

  const forgetCommitFiles = (pullRequest: PullRequestTarget) =>
    Effect.gen(function* () {
      const wanted = pullRequestTargetKey(pullRequest)
      const keys = [...(yield* Cache.keys(commitFiles))]
      yield* Effect.forEach(
        keys.filter(key => pullRequestTargetKey(key.pullRequest) === wanted),
        key => Cache.invalidate(commitFiles, key),
        { discard: true },
      )
    })

  const forgetFiles = (pullRequest: PullRequestTarget) =>
    Effect.gen(function* () {
      const wanted = pullRequestTargetKey(pullRequest)
      const keys = [...(yield* Cache.keys(files))]
      yield* Effect.forEach(
        keys.filter(key => pullRequestTargetKey(key.pullRequest) === wanted),
        key => Cache.invalidate(files, key),
        { discard: true },
      )
    })

  const forgetTimeline = (pullRequest: PullRequestTarget) =>
    Effect.gen(function* () {
      const wanted = pullRequestTargetKey(pullRequest)
      const keys = [...(yield* Cache.keys(timelines))]
      yield* Effect.forEach(
        keys.filter(key => pullRequestTargetKey(key.pullRequest) === wanted),
        key => Cache.invalidate(timelines, key),
        { discard: true },
      )
    })

  const invalidate = (target: Option.Option<PullRequestTarget>) =>
    Option.match(target, {
      onNone: () =>
        Effect.gen(function* () {
          yield* Cache.invalidateAll(details)
          yield* Cache.invalidateAll(checks)
          yield* Cache.invalidateAll(files)
          yield* Cache.invalidateAll(commits)
          yield* Cache.invalidateAll(timelines)
          yield* Cache.invalidateAll(commitFiles)
          yield* Cache.invalidateAll(activities)
          yield* Cache.invalidateAll(reactors)
          return yield* pullRequestList.invalidate
        }),
      onSome: pullRequest =>
        Effect.gen(function* () {
          yield* Cache.invalidate(details, caseFoldedTarget(pullRequest))
          yield* Cache.invalidate(checks, caseFoldedTarget(pullRequest))
          yield* forgetFiles(pullRequest)
          yield* Cache.invalidate(commits, caseFoldedTarget(pullRequest))
          yield* forgetTimeline(pullRequest)
          yield* forgetCommitFiles(pullRequest)
          yield* forgetActivity(pullRequest)
          yield* forgetReactors(pullRequest)
          const invalidatedAt = yield* DateTime.now
          const signal: RefetchSignal = { reason: 'invalidated', at: invalidatedAt, pullRequest }
          yield* refetchSignals.publish(signal)

          return { invalidatedAt }
        }),
    }).pipe(Effect.withSpan('pull request details invalidate'))

  return PullRequestDetails.of({
    detail: target => Cache.get(details, caseFoldedTarget(target)),
    readFreshDetail: target =>
      Effect.andThen(Cache.invalidate(details, caseFoldedTarget(target)), Cache.get(details, caseFoldedTarget(target))).pipe(
        Effect.withSpan('pull request details fresh read'),
      ),
    checks: target => Cache.get(checks, caseFoldedTarget(target)),
    files: input => Cache.get(files, filesKeyOf(input)),
    commits: target => Cache.get(commits, caseFoldedTarget(target)),
    timeline: input => Cache.get(timelines, timelineKeyOf(input.pullRequest, input.before)),
    commitFiles: input => Cache.get(commitFiles, commitFilesKeyOf(input.pullRequest, input.sha, input.page)),
    activity: input => Effect.map(Cache.get(activities, activityCacheKeyOf(input, input.depth ?? 1)), entry => entry.output),
    reactors: input => Cache.get(reactors, reactorsKeyOf(input.pullRequest, input.subjectId, input.signature)),
    invalidate,
  })
})

export const layerPullRequestDetails = Layer.effect(PullRequestDetails, makePullRequestDetails)
