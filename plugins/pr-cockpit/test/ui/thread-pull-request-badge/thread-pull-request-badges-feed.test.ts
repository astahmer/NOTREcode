import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { makeThreadLinksKernel } from '../../support/ui/thread-links-kernel.ts'
import { threadBadgeUpdates } from '../../../src/ui/thread-pull-request-badge/thread-pull-request-badges-feed.ts'

const created = Date.parse('2026-12-01T09:00:00Z')
const seven = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })

describe('threadBadgeUpdates', () => {
  it.effect('follows the one badge stream with the same input for every row, and keeps one thread’s badge', () =>
    Effect.gen(function* () {
      const { client, server } = yield* makeThreadLinksKernel({
        threads: [
          { id: 't1', project: '/work/octo-repo', createdAt: created, updatedAt: created },
          { id: 't2', project: '/work/octo-repo', createdAt: created, updatedAt: created },
        ],
        origins: { '/work/octo-repo': makeRepositoryRef() },
        forges: [makeInMemoryForgeStrategy({ viewer: 'ada', details: [seven] })],
      })
      const updates = yield* threadBadgeUpdates('t1').pipe(Stream.take(2), Stream.runCollect, Effect.provide(client.layer), Effect.forkScoped)
      yield* Effect.repeat(Effect.yieldNow, { times: 20 })

      yield* server.provideDirectory(server.threadPullRequests.link({ threadId: ThreadId.make('t2'), text: '#7' }))
      yield* server.provideDirectory(server.threadPullRequests.link({ threadId: ThreadId.make('t1'), text: '#7' }))

      const badges = yield* Fiber.join(updates)
      expect(badges[0]).toBeNull()
      expect(badges[1]).toMatchObject({ pullRequest: makePullRequestTarget(7), title: 'Add the merge queue', state: 'open' })
      expect(client.calls()).toEqual([{ operation: 'prCockpit.threads.pullRequestBadges', input: {}, replay: true }])
    }),
  )
})
