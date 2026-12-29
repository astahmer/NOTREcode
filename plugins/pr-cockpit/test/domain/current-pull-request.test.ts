import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestTarget } from '../support/pull-request-fixtures.ts'
import { makePullRequestSnapshot, makeThreadPullRequestLink } from '../support/thread-link-fixtures.ts'
import {
  aggregatePullRequestState,
  currentPullRequestOf,
  orderThreadPullRequestLinks,
  threadPullRequestBadgeOf,
} from '../../src/domain/current-pull-request.ts'

const open = (number: number, updatedAt: string, overrides: Parameters<typeof makePullRequestSnapshot>[0] = {}) =>
  makeThreadPullRequestLink({ number, snapshot: makePullRequestSnapshot({ state: 'open', updatedAt, ...overrides }) })
const merged = (number: number, updatedAt: string) =>
  makeThreadPullRequestLink({ number, snapshot: makePullRequestSnapshot({ state: 'merged', updatedAt, closedAt: updatedAt }) })
const closed = (number: number, updatedAt: string) =>
  makeThreadPullRequestLink({ number, snapshot: makePullRequestSnapshot({ state: 'closed', updatedAt, closedAt: updatedAt }) })
const unread = (number: number, linkedAt: string) => makeThreadPullRequestLink({ number, linkedAt, snapshot: null })

describe('currentPullRequestOf', () => {
  it('is nothing for a thread without links', () => {
    expect(currentPullRequestOf([])).toBeNull()
  })

  it('is the one open pull request, whatever else is linked', () => {
    const current = currentPullRequestOf([merged(1, '2026-12-13T11:00:00Z'), open(2, '2026-12-01T09:00:00Z'), closed(3, '2026-12-13T12:00:00Z')])

    expect(current?.link.pullRequest).toEqual(makePullRequestTarget(2))
    expect(current?.otherOpenCount).toBe(0)
  })

  it('is the most recently updated open one when several are open, and counts the other open ones', () => {
    const current = currentPullRequestOf([
      open(1, '2026-12-13T09:00:00Z'),
      open(2, '2026-12-13T11:00:00Z'),
      open(3, '2026-12-13T10:00:00Z'),
      merged(4, '2026-12-13T12:00:00Z'),
    ])

    expect(current?.link.pullRequest).toEqual(makePullRequestTarget(2))
    expect(current?.otherOpenCount).toBe(2)
  })

  it('is the most recently updated of any state when none is open', () => {
    const current = currentPullRequestOf([merged(1, '2026-12-13T09:00:00Z'), closed(2, '2026-12-13T10:00:00Z')])

    expect(current?.link.pullRequest).toEqual(makePullRequestTarget(2))
    expect(current?.otherOpenCount).toBe(0)
  })

  it('counts a pull request not read yet as not open, ordered by when it was linked', () => {
    expect(currentPullRequestOf([unread(1, '2026-12-13T12:00:00Z'), open(2, '2026-12-01T09:00:00Z')])?.link.pullRequest).toEqual(makePullRequestTarget(2))
    expect(currentPullRequestOf([merged(1, '2026-12-13T09:00:00Z'), unread(2, '2026-12-13T12:00:00Z')])?.link.pullRequest).toEqual(makePullRequestTarget(2))
  })
})

describe('aggregatePullRequestState', () => {
  it('is nothing for no link, and unknown while no link has been read', () => {
    expect(aggregatePullRequestState([])).toBeNull()
    expect(aggregatePullRequestState([unread(1, '2026-12-13T12:00:00Z')])).toBe('unknown')
  })

  it('is draft when every open one is a draft', () => {
    expect(aggregatePullRequestState([open(1, '2026-12-13T09:00:00Z', { isDraft: true }), merged(2, '2026-12-13T10:00:00Z')])).toBe('draft')
    expect(aggregatePullRequestState([open(1, '2026-12-13T09:00:00Z', { isDraft: true }), open(2, '2026-12-13T10:00:00Z', { isDraft: true })])).toBe('draft')
  })

  it('is open when any open one is ready for review', () => {
    expect(aggregatePullRequestState([open(1, '2026-12-13T09:00:00Z', { isDraft: true }), open(2, '2026-12-13T10:00:00Z')])).toBe('open')
  })

  it('is merged when every read one is merged, and closed when none is open and one was closed', () => {
    expect(aggregatePullRequestState([merged(1, '2026-12-13T09:00:00Z'), merged(2, '2026-12-13T10:00:00Z'), unread(3, '2026-12-13T10:00:00Z')])).toBe('merged')
    expect(aggregatePullRequestState([merged(1, '2026-12-13T09:00:00Z'), closed(2, '2026-12-13T10:00:00Z')])).toBe('closed')
  })
})

describe('threadPullRequestBadgeOf', () => {
  it('is nothing without links', () => {
    expect(threadPullRequestBadgeOf([])).toBeNull()
  })

  it('names the current pull request, the aggregate state, its checks and how many other open ones there are', () => {
    const badge = threadPullRequestBadgeOf([
      open(1, '2026-12-13T09:00:00Z', { checksState: 'failing', title: 'Older' }),
      open(2, '2026-12-13T11:00:00Z', { checksState: 'passing', title: 'Add the merge queue' }),
    ])

    expect(badge).toEqual({
      pullRequest: makePullRequestTarget(2),
      title: 'Add the merge queue',
      state: 'open',
      isDraft: false,
      checksState: 'passing',
      otherOpenCount: 1,
    })
  })

  it('carries no title nor checks for a pull request not read yet', () => {
    expect(threadPullRequestBadgeOf([unread(4, '2026-12-13T12:00:00Z')])).toEqual({
      pullRequest: makePullRequestTarget(4),
      title: null,
      state: 'unknown',
      isDraft: false,
      checksState: null,
      otherOpenCount: 0,
    })
  })
})

describe('orderThreadPullRequestLinks', () => {
  it('lists the current pull request first, then the other open ones, then the rest, each most recently updated first', () => {
    const ordered = orderThreadPullRequestLinks([
      merged(1, '2026-12-13T12:00:00Z'),
      open(2, '2026-12-13T09:00:00Z'),
      unread(3, '2026-12-13T08:00:00Z'),
      open(4, '2026-12-13T11:00:00Z'),
      closed(5, '2026-12-13T10:00:00Z'),
    ])

    expect(ordered.map(link => link.pullRequest.number)).toEqual([4, 2, 1, 5, 3])
  })

  it('keeps the order of links that tie', () => {
    expect(orderThreadPullRequestLinks([merged(7, '2026-12-13T09:00:00Z'), merged(6, '2026-12-13T09:00:00Z')]).map(link => link.pullRequest.number)).toEqual([
      7, 6,
    ])
  })
})
