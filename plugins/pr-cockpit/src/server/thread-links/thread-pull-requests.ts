import { Context, DateTime, Effect, Layer, Match, Option } from 'effect'
import type { PullRequestLinkedThreadsOutput } from '../../contracts/pull-request-linked-threads-contract.ts'
import { PrCockpitThreadLinksUnavailable } from '../../contracts/thread-pull-requests-contracts.ts'
import type {
  LinkThreadPullRequestInput,
  LinkThreadPullRequestOutput,
  ThreadPullRequestEntry,
  ThreadPullRequestsOutput,
  UnlinkThreadPullRequestInput,
  UnlinkThreadPullRequestOutput,
} from '../../contracts/thread-pull-requests-contracts.ts'
import { currentPullRequestOf, orderThreadPullRequestLinks } from '../../domain/current-pull-request.ts'
import type { ForgeSignIn } from '../../domain/forge-sign-in.ts'
import { parsePullRequestLinkText } from '../../domain/pull-request-link-text.ts'
import { pullRequestTargetOf } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import { snapshotOfPullRequestDetail } from '../../domain/thread-pull-request-link.ts'
import type { LinkedThread, ThreadId } from '../../domain/thread-pull-request-link.ts'
import { repositorySlug } from '../../domain/forge-repository.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import { forkParentOfLookup } from '../forge/forge-strategy.ts'
import type { ForgeStrategy } from '../forge/forge-strategy.ts'
import { PullRequestDetails } from '../pull-requests/pull-request-details.ts'
import { Repositories } from '../repositories/repositories.ts'
import { ThreadDirectory } from '../threads/thread-directory.ts'
import type { LinkedThreadNotFound, ThreadsUnavailable } from '../threads/thread-directory.ts'
import { ThreadPullRequestBadges } from './thread-pull-request-badges.ts'
import { ThreadPullRequestLinkStore } from './thread-pull-request-link-store.ts'
import type { ThreadLinkStorageFailed } from './thread-pull-request-link-store.ts'

export interface ThreadPullRequestsShape {
  readonly list: (threadId: ThreadId) => Effect.Effect<ThreadPullRequestsOutput, PrCockpitThreadLinksUnavailable, ThreadDirectory>
  readonly link: (input: LinkThreadPullRequestInput) => Effect.Effect<LinkThreadPullRequestOutput, PrCockpitThreadLinksUnavailable, ThreadDirectory>
  readonly unlink: (input: UnlinkThreadPullRequestInput) => Effect.Effect<UnlinkThreadPullRequestOutput, PrCockpitThreadLinksUnavailable>
  readonly linkedThreads: (pullRequest: PullRequestTarget) => Effect.Effect<PullRequestLinkedThreadsOutput, PrCockpitThreadLinksUnavailable, ThreadDirectory>
  readonly refreshLinkedSnapshots: (pullRequest: PullRequestTarget) => Effect.Effect<void, PrCockpitThreadLinksUnavailable>
  readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void, PrCockpitThreadLinksUnavailable>
  readonly forgetDeletedThreads: Effect.Effect<ReadonlyArray<ThreadId>, PrCockpitThreadLinksUnavailable, ThreadDirectory>
}

export class ThreadPullRequests extends Context.Service<ThreadPullRequests, ThreadPullRequestsShape>()('pr-cockpit/server/thread-links/ThreadPullRequests') {}

const unavailable = (error: ThreadLinkStorageFailed | ThreadsUnavailable) =>
  new PrCockpitThreadLinksUnavailable({
    message: error.message,
    hint:
      error._tag === 'ThreadsUnavailable'
        ? 'NOTREcode answers threads from its threads plugin: check it is enabled with `notre plugins list threads`.'
        : 'PR Cockpit keeps thread links in NOTREcode’s database: see `notre plugins history pr-cockpit`, then retry.',
  })

interface FoundPullRequest {
  readonly _tag: 'Found'
  readonly detail: PullRequestDetail
  readonly fetchedAt: DateTime.Utc
}

interface NumberCandidates {
  readonly _tag: 'Candidates'
  readonly strategy: ForgeStrategy
  readonly candidates: ReadonlyArray<PullRequestTarget>
}

type LinkRefusal = Exclude<LinkThreadPullRequestOutput, { readonly _tag: 'Linked' | 'AlreadyLinked' }>

type TextResolution =
  | { readonly _tag: 'Go'; readonly strategy: ForgeStrategy; readonly candidates: ReadonlyArray<PullRequestTarget> }
  | LinkThreadPullRequestOutput

const resolvedText = (strategy: ForgeStrategy, candidates: ReadonlyArray<PullRequestTarget>): TextResolution => ({
  _tag: 'Go',
  strategy,
  candidates,
})

const threadNotFound = (error: LinkedThreadNotFound) => ({ _tag: 'ThreadNotFound', message: `${error.message}: it may have been deleted.` }) as const

const makeThreadPullRequests: Effect.Effect<
  ThreadPullRequestsShape,
  never,
  ThreadPullRequestLinkStore | ThreadPullRequestBadges | Repositories | ForgeRegistry | PullRequestDetails
> = Effect.gen(function* () {
  const store = yield* ThreadPullRequestLinkStore
  const badges = yield* ThreadPullRequestBadges
  const repositories = yield* Repositories
  const registry = yield* ForgeRegistry
  const details = yield* PullRequestDetails

  const signInsFor = Effect.fnUntraced(function* (hosts: ReadonlyArray<PullRequestTarget['host']>) {
    const strategies = [...new Set(hosts)].flatMap(host => Option.toArray(registry.strategyFor(host)))
    const viewers = yield* Effect.forEach(strategies, strategy => Effect.result(strategy.viewer), { concurrency: 'unbounded' })

    return strategies.flatMap((strategy, index): ReadonlyArray<ForgeSignIn> => {
      const viewer = viewers[index]
      return viewer?._tag === 'Failure' && viewer.failure._tag === 'ForgeSignInRequired'
        ? [{ host: strategy.host, forgeName: strategy.forgeName, reason: viewer.failure.reason, message: viewer.failure.message, hint: viewer.failure.hint }]
        : []
    })
  })

  const list = Effect.fn('thread pull requests list')(function* (threadId: ThreadId) {
    const directory = yield* ThreadDirectory
    const thread = yield* Effect.result(directory.getThread(threadId))
    if (thread._tag === 'Failure') {
      if (thread.failure._tag === 'LinkedThreadNotFound') {
        return threadNotFound(thread.failure) satisfies ThreadPullRequestsOutput
      }
      return yield* thread.failure
    }
    const links = yield* store.listThreadLinks(threadId)
    const entries = orderThreadPullRequestLinks(links).map((link): ThreadPullRequestEntry => ({
      link,
      forge: Option.getOrNull(
        Option.map(registry.strategyFor(link.pullRequest.host), strategy => ({
          forgeName: strategy.forgeName,
          capabilities: strategy.capabilities,
        })),
      ),
    }))
    const current = currentPullRequestOf(links)
    const output: ThreadPullRequestsOutput = {
      _tag: 'Listed',
      threadId,
      entries,
      current: current === null ? null : { pullRequest: current.link.pullRequest, otherOpenCount: current.otherOpenCount },
      signIn: yield* signInsFor(links.map(link => link.pullRequest.host)),
    }

    return output
  }, Effect.mapError(unavailable))

  const findFirst = Effect.fnUntraced(function* (strategy: ForgeStrategy, candidates: ReadonlyArray<PullRequestTarget>) {
    for (const candidate of candidates) {
      const answer = yield* details.detail(candidate)
      if (answer._tag === 'NotFound') {
        continue
      }
      return Match.valueTags(answer, {
        Found: answer => ({ _tag: 'Found', detail: answer.detail, fetchedAt: answer.fetchedAt }) satisfies FoundPullRequest,
        SignInRequired: answer =>
          ({
            _tag: 'SignInRequired',
            host: answer.host,
            forgeName: answer.forgeName,
            reason: answer.reason,
            message: answer.message,
            hint: answer.hint,
          }) satisfies LinkRefusal,
        UnsupportedHost: answer => ({ _tag: 'UnsupportedHost', host: answer.host, message: answer.message }) satisfies LinkRefusal,
        ForgeRequestFailed: answer =>
          ({ _tag: 'ForgeRequestFailed', host: answer.host, forgeName: answer.forgeName, message: answer.message }) satisfies LinkRefusal,
      })
    }

    const where = candidates.map(candidate => candidate.repository).join(' or ')
    const number = candidates[0]?.number
    return { _tag: 'PullRequestNotFound', message: `${strategy.forgeName} shows you no pull request #${number} in ${where}.` } satisfies LinkRefusal
  })

  const candidatesForNumber = Effect.fnUntraced(function* (project: string | null, number: PullRequestTarget['number']) {
    if (project === null) {
      return {
        _tag: 'NoProjectRepository',
        message: `This thread has no project to read #${number} in: paste the pull request’s address instead.`,
      } satisfies LinkRefusal
    }
    const origin = yield* Effect.result(repositories.originOf(project))
    if (origin._tag === 'Failure') {
      return { _tag: 'NoProjectRepository', message: `${origin.failure.message}: paste the pull request’s address instead.` } satisfies LinkRefusal
    }
    const strategy = registry.strategyFor(origin.success.host)
    if (Option.isNone(strategy)) {
      return {
        _tag: 'NoProjectRepository',
        message: `This thread’s repository is on ${origin.success.host}, which PR Cockpit cannot read: paste a pull request’s address instead.`,
      } satisfies LinkRefusal
    }
    const forkParent = Option.flatMap(yield* Effect.option(strategy.value.lookUpRepository(origin.success)), forkParentOfLookup)

    const repositoriesToTry = [...Option.toArray(forkParent), origin.success]
    const resolved: NumberCandidates = {
      _tag: 'Candidates',
      strategy: strategy.value,
      candidates: repositoriesToTry.map((repository): PullRequestTarget => ({ host: repository.host, repository: repositorySlug(repository), number })),
    }
    return resolved
  })

  const link = Effect.fn('thread pull requests link')(function* (input: LinkThreadPullRequestInput) {
    const directory = yield* ThreadDirectory
    const thread = yield* Effect.result(directory.getThread(input.threadId))
    if (thread._tag === 'Failure') {
      if (thread.failure._tag === 'LinkedThreadNotFound') {
        return threadNotFound(thread.failure) satisfies LinkThreadPullRequestOutput
      }
      return yield* thread.failure
    }
    const text = parsePullRequestLinkText(input.text)
    const resolution = yield* Match.valueTags(text, {
      Invalid: text => Effect.succeed<TextResolution>({ _tag: 'InvalidText', message: text.message }),
      Url: text => {
        const found = registry.strategyFor(text.host)
        if (Option.isNone(found)) {
          const supported = registry
            .strategies()
            .map(each => each.host)
            .join(', ')
          return Effect.succeed<TextResolution>({
            _tag: 'UnsupportedHost',
            host: text.host,
            message: `PR Cockpit reads no forge on ${text.host}: link a pull request on ${supported}.`,
          })
        }
        const target = found.value.pullRequestTargetFromUrl(new URL(text.url))
        if (Option.isNone(target)) {
          return Effect.succeed<TextResolution>({
            _tag: 'InvalidText',
            message: `That address is not a pull request on ${found.value.forgeName}.`,
          })
        }
        return Effect.succeed(resolvedText(found.value, [target.value]))
      },
      Number: text =>
        Effect.gen(function* () {
          const resolved = yield* candidatesForNumber(thread.success.project, text.number)
          if (resolved._tag !== 'Candidates') {
            return resolved
          }

          return resolvedText(resolved.strategy, resolved.candidates)
        }),
    })
    if (resolution._tag !== 'Go') {
      return resolution
    }
    const { strategy, candidates } = resolution
    const found = yield* findFirst(strategy, candidates)
    if (found._tag !== 'Found') {
      return found
    }
    const pullRequest = pullRequestTargetOf(found.detail)
    const outcome = yield* store.linkManually({ threadId: input.threadId, pullRequest, url: found.detail.url, linkedAt: yield* DateTime.now })
    const snapshot = snapshotOfPullRequestDetail(found.detail, found.fetchedAt)
    yield* badges.announceChanged([input.threadId, ...(yield* store.saveSnapshot(pullRequest, snapshot))])

    const link = { ...outcome.link, snapshot }
    return outcome._tag === 'AlreadyLinked'
      ? ({
          _tag: 'AlreadyLinked',
          link,
          message: `#${pullRequest.number} in ${pullRequest.repository} is already linked to this thread.`,
        } satisfies LinkThreadPullRequestOutput)
      : ({ _tag: 'Linked', link, revived: outcome._tag === 'Revived' } satisfies LinkThreadPullRequestOutput)
  }, Effect.mapError(unavailable))

  const unlink = Effect.fn('thread pull requests unlink')(function* (input: UnlinkThreadPullRequestInput) {
    const source = yield* store.unlink(input.threadId, input.pullRequest)
    if (Option.isNone(source)) {
      return {
        _tag: 'NotLinked',
        message: `#${input.pullRequest.number} in ${input.pullRequest.repository} is not linked to this thread.`,
      } satisfies UnlinkThreadPullRequestOutput
    }
    yield* badges.announceChanged([input.threadId])

    return { _tag: 'Unlinked', source: source.value } satisfies UnlinkThreadPullRequestOutput
  }, Effect.mapError(unavailable))

  const linkedThreads = Effect.fn('thread pull requests linked threads')(function* (pullRequest: PullRequestTarget) {
    const directory = yield* ThreadDirectory
    const links = yield* store.listPullRequestLinks(pullRequest)
    const threads = yield* Effect.forEach(
      links,
      link =>
        directory.getThread(link.threadId).pipe(
          Effect.map((thread): ReadonlyArray<LinkedThread> =>
            thread.archived ? [] : [{ threadId: link.threadId, title: thread.title, linkedAt: link.linkedAt }],
          ),
          Effect.catchTag('LinkedThreadNotFound', () => Effect.succeed<ReadonlyArray<LinkedThread>>([])),
        ),
      { concurrency: 4 },
    )

    const output: PullRequestLinkedThreadsOutput = { threads: threads.flat() }
    return output
  }, Effect.mapError(unavailable))

  const refreshLinkedSnapshots = Effect.fn('thread pull requests refresh linked snapshots')(function* (pullRequest: PullRequestTarget) {
    if ((yield* store.listPullRequestLinks(pullRequest)).length === 0) {
      return
    }
    const answer = yield* details.detail(pullRequest)
    if (answer._tag !== 'Found') {
      return
    }
    yield* badges.announceChanged(yield* store.saveSnapshot(pullRequest, snapshotOfPullRequestDetail(answer.detail, answer.fetchedAt)))
  }, Effect.mapError(unavailable))

  const forgetThread = (threadId: ThreadId) =>
    Effect.flatMap(store.deleteThreadLinks(threadId), forgotten => (forgotten ? badges.announceChanged([threadId]) : Effect.void)).pipe(
      Effect.mapError(unavailable),
      Effect.withSpan('thread pull requests forget thread'),
    )

  const forgetDeletedThreads = Effect.gen(function* () {
    const directory = yield* ThreadDirectory
    const linked = yield* store.linkedThreadIds
    const lookups = yield* Effect.forEach(linked, threadId => Effect.result(directory.getThread(threadId)), { concurrency: 4 })
    const deleted = linked.filter((_, index) => {
      const lookup = lookups[index]
      return lookup?._tag === 'Failure' && lookup.failure._tag === 'LinkedThreadNotFound'
    })
    yield* Effect.forEach(deleted, threadId => store.deleteThreadLinks(threadId), { discard: true })
    yield* badges.announceChanged(deleted)

    return deleted
  }).pipe(Effect.mapError(unavailable), Effect.withSpan('thread pull requests forget deleted threads'))

  return ThreadPullRequests.of({ list, link, unlink, linkedThreads, refreshLinkedSnapshots, forgetThread, forgetDeletedThreads })
})

export const layerThreadPullRequests = Layer.effect(ThreadPullRequests, makeThreadPullRequests)
