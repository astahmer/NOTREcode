import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestListEntry } from '../support/pull-request-fixtures.ts'
import { groupPullRequestsByInvolvement } from '../../src/domain/involvement-groups.ts'
import { authoredUrgencyTier, mergeReadinessTier, PullRequestSort, sortPullRequests } from '../../src/domain/merge-readiness.ts'

const sizeOf = (additions: number, deletions: number) => ({ additions, deletions, changedFiles: 1 })

const at = (day: number) => `2026-12-0${day}T10:00:00Z`

const numbers = (entries: ReadonlyArray<{ readonly number: number }>) => entries.map(entry => entry.number)

describe('mergeReadinessTier', () => {
  it('puts open pull requests with passing checks and an approval first', () => {
    expect(mergeReadinessTier(makePullRequestListEntry({ checksState: 'passing', reviewDecision: 'approved' }))).toBe(1)
  })

  it('puts open pull requests with passing checks but no approval second', () => {
    expect(mergeReadinessTier(makePullRequestListEntry({ checksState: 'passing', reviewDecision: 'review-required' }))).toBe(2)
  })

  it('puts drafts and every other open pull request third', () => {
    expect(mergeReadinessTier(makePullRequestListEntry({ isDraft: true, checksState: 'passing', reviewDecision: 'approved' }))).toBe(3)
    expect(mergeReadinessTier(makePullRequestListEntry({ checksState: 'failing', reviewDecision: 'approved' }))).toBe(3)
    expect(mergeReadinessTier(makePullRequestListEntry({ checksState: 'pending' }))).toBe(3)
  })

  it('puts closed and merged pull requests fourth', () => {
    expect(mergeReadinessTier(makePullRequestListEntry({ state: 'merged', checksState: 'passing', reviewDecision: 'approved' }))).toBe(4)
    expect(mergeReadinessTier(makePullRequestListEntry({ state: 'closed', mergeability: 'conflicting' }))).toBe(4)
  })

  it('puts open pull requests that conflict with their base last, approved or not', () => {
    expect(mergeReadinessTier(makePullRequestListEntry({ mergeability: 'conflicting', checksState: 'passing', reviewDecision: 'approved' }))).toBe(5)
  })
})

describe('authoredUrgencyTier', () => {
  it('ranks what blocks its author first: conflicts, requested changes, failing checks, drafts, other open, ready, not open', () => {
    const mostUrgentFirst = [
      makePullRequestListEntry({ mergeability: 'conflicting', reviewDecision: 'changes-requested', checksState: 'failing', isDraft: true }),
      makePullRequestListEntry({ reviewDecision: 'changes-requested', checksState: 'failing', isDraft: true }),
      makePullRequestListEntry({ checksState: 'failing', isDraft: true }),
      makePullRequestListEntry({ checksState: 'passing', reviewDecision: 'approved', isDraft: true }),
      makePullRequestListEntry({ checksState: 'passing', reviewDecision: 'review-required' }),
      makePullRequestListEntry({ checksState: 'passing', reviewDecision: 'approved' }),
      makePullRequestListEntry({ state: 'closed', mergeability: 'conflicting' }),
    ]
    expect(mostUrgentFirst.map(authoredUrgencyTier)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })
})

describe('sortPullRequests', () => {
  const ready = makePullRequestListEntry({ number: 1, checksState: 'passing', reviewDecision: 'approved', updatedAt: '2026-12-01T10:00:00Z' })
  const passing = makePullRequestListEntry({ number: 2, checksState: 'passing', updatedAt: '2026-12-05T10:00:00Z' })
  const draft = makePullRequestListEntry({ number: 3, isDraft: true, updatedAt: '2026-12-02T10:00:00Z' })
  const merged = makePullRequestListEntry({ number: 4, state: 'merged', createdAt: '2026-12-03T10:00:00Z', updatedAt: '2026-12-06T10:00:00Z' })
  const conflicting = makePullRequestListEntry({ number: 5, mergeability: 'conflicting', updatedAt: '2026-12-07T10:00:00Z' })
  const otherOpen = makePullRequestListEntry({ number: 6, checksState: 'failing', createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z' })

  it('orders by merge readiness by default, the most recently updated first within a tier', () => {
    expect(numbers(sortPullRequests([conflicting, merged, draft, otherOpen, passing, ready], 'merge-readiness'))).toEqual([1, 2, 6, 3, 4, 5])
  })

  it('puts known sizes first within a merge-readiness tier, the smallest before the largest', () => {
    const unknown = makePullRequestListEntry({ number: 1, updatedAt: '2026-12-09T10:00:00Z' })
    const large = makePullRequestListEntry({ number: 2, changeSize: sizeOf(400, 100), updatedAt: '2026-12-08T10:00:00Z' })
    const small = makePullRequestListEntry({ number: 3, changeSize: sizeOf(2, 3) })
    const smallButNewer = makePullRequestListEntry({ number: 4, changeSize: sizeOf(5, 0), updatedAt: '2026-12-07T10:00:00Z' })
    const approvedLarge = makePullRequestListEntry({ number: 5, checksState: 'passing', reviewDecision: 'approved', changeSize: sizeOf(9000, 0) })
    expect(numbers(sortPullRequests([unknown, large, small, smallButNewer, approvedLarge], 'merge-readiness'))).toEqual([5, 4, 3, 2, 1])
  })

  it('orders by what is blocked on the viewer, ranking each involvement in its own way', () => {
    const mineReady = makePullRequestListEntry({ number: 1, involvement: 'authored', checksState: 'passing', reviewDecision: 'approved', updatedAt: at(9) })
    const mineConflicting = makePullRequestListEntry({ number: 2, involvement: 'authored', mergeability: 'conflicting', updatedAt: at(1) })
    const mineFailing = makePullRequestListEntry({ number: 3, involvement: 'authored', checksState: 'failing', updatedAt: at(2) })
    const mineFailingNewer = makePullRequestListEntry({ number: 4, involvement: 'authored', checksState: 'failing', updatedAt: at(3) })
    const askedMerged = makePullRequestListEntry({ number: 5, involvement: 'review-requested', state: 'merged', updatedAt: at(9) })
    const askedConflicting = makePullRequestListEntry({ number: 6, involvement: 'review-requested', mergeability: 'conflicting', updatedAt: at(2) })
    const askedNewer = makePullRequestListEntry({ number: 7, involvement: 'review-requested', updatedAt: at(3) })
    const otherConflicting = makePullRequestListEntry({ number: 8, mergeability: 'conflicting', updatedAt: at(2) })
    const otherMerged = makePullRequestListEntry({ number: 9, state: 'merged', updatedAt: at(3) })
    const entries = [otherConflicting, askedMerged, mineReady, otherMerged, mineFailing, askedConflicting, mineConflicting, askedNewer, mineFailingNewer]

    expect(numbers(sortPullRequests(entries, 'blocked-on-me'))).toEqual([2, 4, 3, 1, 7, 6, 5, 9, 8])
    expect(
      groupPullRequestsByInvolvement(sortPullRequests(entries, 'blocked-on-me')).map(group => numbers(sortPullRequests(group.entries, 'blocked-on-me'))),
    ).toEqual([
      [2, 4, 3, 1],
      [7, 6, 5],
      [9, 8],
    ])
  })

  it('orders by most recently updated', () => {
    expect(numbers(sortPullRequests([ready, passing, draft, merged, conflicting, otherOpen], 'recently-updated'))).toEqual([5, 4, 2, 6, 3, 1])
  })

  it('orders by newest first, by when each was opened', () => {
    expect(numbers(sortPullRequests([otherOpen, ready, merged], 'newest'))).toEqual([4, 1, 6])
  })

  it('orders by oldest first, by when each was opened, then by most recently updated', () => {
    const sameDayUpdatedLater = makePullRequestListEntry({ number: 9, createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-12-08T10:00:00Z' })
    expect(numbers(sortPullRequests([merged, ready, otherOpen, sameDayUpdatedLater], 'oldest'))).toEqual([9, 6, 1, 4])
  })

  it('orders by lines changed, either way, with unknown sizes last', () => {
    const unknown = makePullRequestListEntry({ number: 1, updatedAt: '2026-12-09T10:00:00Z' })
    const small = makePullRequestListEntry({ number: 2, changeSize: sizeOf(1, 1) })
    const large = makePullRequestListEntry({ number: 3, changeSize: sizeOf(10, 90) })
    const largeNewer = makePullRequestListEntry({ number: 4, changeSize: sizeOf(100, 0), updatedAt: '2026-12-08T10:00:00Z' })
    const empty = makePullRequestListEntry({ number: 5, changeSize: sizeOf(0, 0) })
    const entries = [unknown, small, large, largeNewer, empty]
    expect(numbers(sortPullRequests(entries, 'largest'))).toEqual([4, 3, 2, 5, 1])
    expect(numbers(sortPullRequests(entries, 'smallest'))).toEqual([5, 2, 4, 3, 1])
  })

  it('never depends on the input order, whatever the sort', () => {
    const entries = [ready, passing, draft, merged, conflicting, otherOpen]
    for (const sort of PullRequestSort.literals) {
      expect(numbers(sortPullRequests(entries.toReversed(), sort))).toEqual(numbers(sortPullRequests(entries, sort)))
    }
  })

  it('breaks ties by repository then number, so the order never depends on the input order', () => {
    const first = makePullRequestListEntry({ number: 7, updatedAt: at(1) })
    const second = makePullRequestListEntry({ number: 8, updatedAt: at(1) })
    expect(numbers(sortPullRequests([second, first], 'recently-updated'))).toEqual([7, 8])
  })

  it('leaves its input as it was', () => {
    const input = [merged, ready]
    sortPullRequests(input, 'merge-readiness')
    expect(numbers(input)).toEqual([4, 1])
  })
})
