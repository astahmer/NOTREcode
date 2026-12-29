import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ThreadPullRequestBadge } from '../../../src/domain/current-pull-request.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  describeThreadPullRequestBadge,
  ReadBadgeParams,
  ThreadPullRequestBadgeIsland,
  ThreadPullRequestBadgeMessage,
} from '../../../src/ui/thread-pull-request-badge/thread-pull-request-badge.ts'

const badgeOf = (overrides: Partial<ThreadPullRequestBadge> = {}): ThreadPullRequestBadge => ({
  pullRequest: makePullRequestTarget(12),
  title: 'Add the merge queue',
  state: 'open',
  isDraft: false,
  checksState: 'passing',
  otherOpenCount: 0,
  ...overrides,
})

const sceneWith = (badge: ThreadPullRequestBadge | null) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadPullRequestBadgeIsland, {})

    return s.resolve(ReadBadgeParams, ThreadPullRequestBadgeMessage.CompletedReadBadgeParams({ threadId: 't1' })).given({ threadId: 't1', badge })
  })

describe('ThreadPullRequestBadge scene', () => {
  it.effect('draws nothing for a thread without linked pull requests', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(null)
      s.expect(HtmlLocator.role('img')).toBeAbsent().expect(Locator.attr('data-thread-pull-request-badge')).toBeAbsent()
    }),
  )

  it.effect('names the current pull request, its state and title, as one image with a tooltip', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(badgeOf())
      s.expect(HtmlLocator.role('img', { name: 'Pull request #12, open: Add the merge queue' }))
        .toHaveText('#12')
        .expect(Locator.attr('data-thread-pull-request-badge'))
        .toHaveAttribute('data-tip', 'Pull request #12, open: Add the merge queue')
    }),
  )

  it.effect('adds +N for the other open pull requests, and says a pull request not read yet is waiting', () =>
    Effect.gen(function* () {
      const several = yield* sceneWith(badgeOf({ otherOpenCount: 2, state: 'draft' }))
      several.expect(HtmlLocator.role('img', { name: 'Pull request #12, draft: Add the merge queue, 2 more open' })).toHaveText('#12+2')

      const waiting = yield* sceneWith(badgeOf({ state: 'unknown', title: null, checksState: null }))
      waiting.expect(HtmlLocator.role('img', { name: 'Pull request #12, waiting for forge state' })).toExist()
    }),
  )

  it('describes merged and closed aggregates in words', () => {
    expect(describeThreadPullRequestBadge(badgeOf({ state: 'merged' }))).toBe('Pull request #12, merged: Add the merge queue')
    expect(describeThreadPullRequestBadge(badgeOf({ state: 'closed' }))).toBe('Pull request #12, closed: Add the merge queue')
  })
})
