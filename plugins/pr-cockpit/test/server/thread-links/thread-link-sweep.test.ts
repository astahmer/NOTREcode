import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Fiber, Logger, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { ForgeRateLimit } from '../../../src/domain/forge-rate-limit.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryThread } from '../../support/in-memory-thread-kernel.ts'
import { makePullRequestDetail, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import { legacyPullRequestSnapshotJson } from '../../support/thread-link-fixtures.ts'
import { makeThreadLinksTestServer } from '../../support/thread-links-test-server.ts'

const NOW = Date.parse('2026-12-13T12:00:00Z')
const upstream = makeRepositoryRef({ owner: 'octo-org', name: 'octo-repo' })
const fork = makeRepositoryRef({ owner: 'grace', name: 'octo-repo' })
const threadId = ThreadId.make('t1')
const seven = makePullRequestTarget(7)

const sevenOf = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({
    number: 7,
    repository: upstream,
    headBranch: 'merge-queue',
    isCrossRepository: true,
    headRepositoryOwner: 'grace',
    createdAt: '2026-12-11T09:00:00Z',
    updatedAt: '2026-12-13T11:55:00Z',
    ...overrides,
  })

const threadOf = (overrides: Partial<InMemoryThread> = {}): InMemoryThread => ({
  id: 't1',
  project: '/work/octo-repo',
  createdAt: Date.parse('2026-12-10T09:00:00Z'),
  updatedAt: NOW - 60 * 60_000,
  workspaceBranch: 'merge-queue',
  ...overrides,
})

const serverWith = (options: { readonly forge: InMemoryForgeStrategy; readonly threads?: ReadonlyArray<InMemoryThread> }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    return yield* makeThreadLinksTestServer({ threads: options.threads ?? [threadOf()], origins: { '/work/octo-repo': fork }, forges: [options.forge] })
  })

const forgeWith = (details = [sevenOf()]) =>
  makeInMemoryForgeStrategy({ viewer: 'ada', forgeName: 'GitHub', details, forkParents: [{ fork, parent: upstream }] })

const settle = Effect.repeat(Effect.yieldNow, { times: 7 })

const advance = (seconds: number) =>
  Effect.gen(function* () {
    for (let elapsed = 0; elapsed < seconds; elapsed += 30) {
      yield* TestClock.adjust('30 seconds')
    }
  })

const followFeed = (server: Effect.Success<ReturnType<typeof serverWith>>) =>
  Effect.gen(function* () {
    const follower = yield* server.sweep.whileFollowed(server.badges.feed).pipe(Stream.runDrain, Effect.forkScoped)
    yield* settle

    return follower
  })

describe('ThreadLinkSweep', () => {
  it.effect('runs only while someone follows the badge feed, and stops when the last follower leaves', () =>
    Effect.gen(function* () {
      const forge = forgeWith()
      const server = yield* serverWith({ forge, threads: [threadOf({ workspaceBranch: null })] })
      yield* server.store.linkManually({ threadId, pullRequest: seven, url: sevenOf().url, linkedAt: DateTime.makeUnsafe(NOW) })

      yield* advance(300)
      expect(forge.detailReads()).toEqual([])
      expect(server.threadKernel.calls()).toEqual([])

      const first = yield* followFeed(server)
      const second = yield* followFeed(server)
      expect(forge.detailReads()).toEqual([seven])
      yield* Fiber.interrupt(first)
      yield* advance(60)
      expect(forge.detailReads()).toHaveLength(2)

      yield* Fiber.interrupt(second)
      const callsWhenStopped = server.threadKernel.calls().length
      yield* advance(600)
      expect(forge.detailReads()).toHaveLength(2)
      expect(server.threadKernel.calls()).toHaveLength(callsWhenStopped)
    }),
  )

  it.effect('reads a recently updated pull request every minute, and never again once it is merged', () =>
    Effect.gen(function* () {
      const forge = forgeWith()
      const server = yield* serverWith({ forge, threads: [] })
      yield* server.store.linkManually({ threadId, pullRequest: seven, url: sevenOf().url, linkedAt: DateTime.makeUnsafe(NOW) })
      yield* followFeed(server)
      expect(forge.detailReads()).toHaveLength(1)

      yield* advance(120)
      expect(forge.detailReads()).toHaveLength(3)

      forge.updateDetail(sevenOf({ state: 'merged', mergedAt: '2026-12-13T12:02:30Z', updatedAt: '2026-12-13T12:02:30Z' }))
      yield* advance(60)
      expect(forge.detailReads()).toHaveLength(4)
      expect((yield* server.store.listThreadLinks(threadId))[0]?.snapshot?.state).toBe('merged')

      yield* advance(1200)
      expect(forge.detailReads()).toHaveLength(4)
    }),
  )

  it.effect('refreshes a legacy snapshot without autoMergeAllowed from the forge instead of failing the sweep', () =>
    Effect.gen(function* () {
      const forge = forgeWith()
      const server = yield* serverWith({ forge })
      yield* server.store.linkManually({ threadId, pullRequest: seven, url: sevenOf().url, linkedAt: DateTime.makeUnsafe(NOW) })
      yield* server.writeThreadSnapshotJson(
        threadId,
        legacyPullRequestSnapshotJson({
          updatedAt: '2026-12-13T11:55:00.000Z',
          syncedAt: '2026-12-13T11:57:00.000Z',
        }),
      )
      expect((yield* server.store.listThreadLinks(threadId))[0]?.snapshot?.merge.autoMergeAllowed).toBe(false)

      yield* followFeed(server)

      expect(forge.detailReads()).toContainEqual(seven)
      expect((yield* server.store.listThreadLinks(threadId))[0]?.snapshot?.merge.autoMergeAllowed).toBe(true)
    }),
  )

  it.effect('finds the pull request of a thread’s branch in the parent of its fork, links it as found from the branch and reads it at once', () =>
    Effect.gen(function* () {
      const forge = forgeWith()
      const server = yield* serverWith({ forge })
      const changes = yield* server.badges.feed.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
      yield* settle

      yield* followFeed(server)

      expect(forge.branchLookups()).toEqual([
        { repository: fork, headRepository: fork, headBranch: 'merge-queue' },
        { repository: upstream, headRepository: fork, headBranch: 'merge-queue' },
      ])
      const links = yield* server.store.listThreadLinks(threadId)
      expect(links).toMatchObject([{ pullRequest: seven, source: 'branch', snapshot: { headBranch: 'merge-queue', state: 'open' } }])
      expect((yield* Fiber.join(changes))[1]).toMatchObject({ _tag: 'Changed', threadId, badge: { pullRequest: seven, state: 'open' } })
    }),
  )

  it.effect('does not look a thread up again while it has an open link on its branch, and never adds back a dismissed one', () =>
    Effect.gen(function* () {
      const forge = forgeWith()
      const server = yield* serverWith({ forge })
      yield* followFeed(server)
      expect(forge.branchLookups()).toHaveLength(2)

      yield* advance(120)
      expect(forge.branchLookups()).toHaveLength(2)

      yield* server.store.unlink(threadId, seven)
      yield* advance(120)
      expect(forge.branchLookups().length).toBeGreaterThan(2)
      expect(yield* server.store.listThreadLinks(threadId)).toEqual([])
    }),
  )

  it.effect('skips a pull request closed before the thread was created, a thread without a workspace, and a quiet thread looked up recently', () =>
    Effect.gen(function* () {
      const forge = forgeWith([sevenOf({ state: 'merged', mergedAt: '2026-12-05T09:00:00Z', createdAt: '2026-12-01T09:00:00Z' })])
      const server = yield* serverWith({
        forge,
        threads: [threadOf(), threadOf({ id: 'no-workspace', workspaceBranch: undefined }), threadOf({ id: 'quiet', updatedAt: NOW - 3 * 24 * 60 * 60_000 })],
      })
      yield* followFeed(server)
      expect(yield* server.store.listAllLinks).toEqual([])
      const lookedUp = forge.branchLookups().length
      expect(lookedUp).toBe(4)

      yield* advance(600)
      expect(forge.branchLookups().length - lookedUp).toBe(20)
    }),
  )

  it.effect('warns once about a workspace it cannot read, naming the thread and what jj said, and again only after it recovered', () => {
    const warnings: Array<unknown> = []
    const stale = threadOf({
      title: 'Queue merges',
      updatedAt: NOW,
      workspaceFailure: {
        _tag: 'JjCommandFailed',
        command: 'jj log',
        exitCode: 1,
        stderr: 'Error: The working copy is stale (not updated since operation 6e5689d9b014).\n',
        hint: 'Read the stderr message.',
      },
    })
    const staleWarning = [
      'PR Cockpit thread link sweep: branch lookup failed for thread t1 (Queue merges)',
      'NOTREcode workspaces unreadable: Error: The working copy is stale (not updated since operation 6e5689d9b014). Read the stderr message.',
    ]
    return Effect.gen(function* () {
      const server = yield* serverWith({ forge: forgeWith(), threads: [stale] })
      yield* followFeed(server)
      expect(warnings).toEqual([staleWarning])

      yield* advance(300)
      expect(warnings).toHaveLength(1)

      server.threadKernel.upsertThread(threadOf({ updatedAt: NOW, workspaceBranch: null }))
      yield* advance(60)
      server.threadKernel.upsertThread(stale)
      yield* advance(60)
      expect(warnings).toEqual([staleWarning, staleWarning])
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void warnings.push(message))])))
  })

  it.effect('reads nothing from a forge under 10% of its rate limit', () =>
    Effect.gen(function* () {
      const forge = forgeWith()
      const server = yield* serverWith({ forge })
      yield* server.store.linkManually({
        threadId,
        pullRequest: makePullRequestTarget(9),
        url: 'https://github.com/octo-org/octo-repo/pull/9',
        linkedAt: DateTime.makeUnsafe(NOW),
      })
      yield* server.rateLimits.record(
        Option.some(
          ForgeRateLimit.make({
            host: ForgeHost.make('github.com'),
            resource: 'graphql',
            limit: 5000,
            remaining: 100,
            resetAt: DateTime.makeUnsafe(NOW + 3_600_000),
          }),
        ),
      )

      yield* followFeed(server)
      yield* advance(300)

      expect(forge.detailReads()).toEqual([])
      expect(forge.branchLookups()).toEqual([])
    }),
  )
})
