import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ThreadPullRequestBadge } from '../../../src/domain/current-pull-request.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  ReadBadgeParams,
  ThreadPullRequestBadgeIsland,
  ThreadPullRequestBadgeMessage,
} from '../../../src/ui/thread-pull-request-badge/thread-pull-request-badge.ts'

const badge: ThreadPullRequestBadge = {
  pullRequest: makePullRequestTarget(12),
  title: 'Add the merge queue',
  state: 'open',
  isDraft: false,
  checksState: 'passing',
  otherOpenCount: 0,
}

const configuredStory = (threadId = 't1') =>
  Effect.gen(function* () {
    const s = yield* Story.make(ThreadPullRequestBadgeIsland, {})

    s.resolve(ReadBadgeParams, ThreadPullRequestBadgeMessage.CompletedReadBadgeParams({ threadId }))
    return s
  })

describe('ThreadPullRequestBadge story', () => {
  it.effect('reads its row’s thread, then follows the badge feed for it, and follows nothing for a row without a thread', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadPullRequestBadgeIsland, {})
      s.expectExact(ReadBadgeParams)
      expect(s.subscriptions).toEqual([])

      s.resolve(ReadBadgeParams, ThreadPullRequestBadgeMessage.CompletedReadBadgeParams({ threadId: 't1' }))
      expect(s.subscriptions).toHaveLength(1)
      expect(s.subscriptions[0]).toContain('thread-pull-request-badge')

      const none = yield* configuredStory('')
      expect(none.subscriptions).toEqual([])
    }),
  )

  it.effect('keeps the latest badge the feed gives, and drops it when the thread has none left or the feed fails', () =>
    Effect.gen(function* () {
      const s = yield* configuredStory()

      s.send(ThreadPullRequestBadgeMessage.ReceivedThreadPullRequestBadge({ badge }))
      expect(s.model.badge).toEqual(badge)
      s.send(ThreadPullRequestBadgeMessage.ReceivedThreadPullRequestBadge({ badge: null }))
      expect(s.model.badge).toBeNull()

      s.send(ThreadPullRequestBadgeMessage.ReceivedThreadPullRequestBadge({ badge }))
      s.send(ThreadPullRequestBadgeMessage.FailedThreadPullRequestBadges())
      expect(s.model.badge).toBeNull()
    }),
  )
})
