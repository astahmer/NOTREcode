import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestFile } from '../../support/pull-request-fixtures.ts'
import {
  failMoreFilePage,
  filePageEntryOf,
  filePageLimitReached,
  filePageRelationOf,
  forgetFilePageEntry,
  headMovedFilePage,
  initialFilePageEntry,
  initialFilePagesState,
  moveFilePageEntry,
  receiveMoreFilePage,
  startLoadMoreFilePage,
} from '../../../src/ui/pull-request-detail/file-pages-state.ts'

describe('file pages state', () => {
  it('starts a page once, ignores a second press, and advances only when that page answers', () => {
    const first = startLoadMoreFilePage(initialFilePagesState, 'all-key')
    expect(first.page).toBe(4)
    expect(filePageEntryOf(first.state, 'all-key')).toEqual({ nextPage: 4, loading: true, failure: null })
    expect(startLoadMoreFilePage(first.state, 'all-key').page).toBeNull()
    expect(receiveMoreFilePage(first.state, 'all-key', 5)).toBe(first.state)
    const next = receiveMoreFilePage(first.state, 'all-key', 4)
    expect(filePageEntryOf(next, 'all-key')).toEqual({ nextPage: 5, loading: false, failure: null })
    const retried = startLoadMoreFilePage(next, 'all-key')
    const failed = failMoreFilePage(retried.state, 'all-key', 5, 'away')
    expect(filePageEntryOf(failed, 'all-key').failure).toBe('away')
    expect(startLoadMoreFilePage(failed, 'all-key').page).toBe(5)
    const moved = headMovedFilePage(first.state, 'all-key', 4)
    expect(filePageEntryOf(moved, 'all-key')).toEqual({ nextPage: 4, loading: false, failure: null })
    expect(Object.keys(forgetFilePageEntry(next, 'all-key').entries)).toEqual([])
  })

  it('treats page 31 and 3,000 files as the limit', () => {
    const initial = initialFilePageEntry()
    expect(filePageLimitReached(1, initial)).toBe(false)
    expect(filePageLimitReached(1, { ...initial, nextPage: 31 })).toBe(true)
    expect(filePageLimitReached(3000, { ...initial, nextPage: 30 })).toBe(true)
  })

  it('says a page entry belongs to the same pull request, base, head or commit and first-read list', () => {
    const file = makePullRequestFile({ path: 'src/a.ts' })
    const other = makePullRequestFile({ path: 'src/b.ts' })
    const before = { pullRequest: 'pr', baseBranch: 'main', headSha: 'head-a', commitSha: null, firstRead: [file] }
    expect(filePageRelationOf(before, { ...before, firstRead: [{ ...file }] })).toBe('same')
    expect(filePageRelationOf(before, { ...before, baseBranch: null })).toBe('changed')
    expect(filePageRelationOf({ ...before, baseBranch: null }, before)).toBe('base-became-known')
    expect(filePageRelationOf({ ...before, baseBranch: null }, { ...before, baseBranch: null })).toBe('same')
    expect(filePageRelationOf(before, { ...before, baseBranch: 'develop' })).toBe('changed')
    expect(filePageRelationOf(before, { ...before, pullRequest: 'other' })).toBe('changed')
    expect(filePageRelationOf(before, { ...before, headSha: 'head-b' })).toBe('changed')
    expect(filePageRelationOf(before, { ...before, headSha: null, commitSha: 'commit-a' })).toBe('changed')
    expect(filePageRelationOf(before, { ...before, firstRead: [other] })).toBe('changed')
    expect(filePageRelationOf(before, { ...before, firstRead: [file, other] })).toBe('changed')
    expect(filePageRelationOf(before, { ...before, firstRead: [{ ...file, additions: file.additions + 1 }] })).toBe('changed')
    expect(filePageRelationOf({ ...before, baseBranch: null, commitSha: 'commit-a', headSha: null }, { ...before, commitSha: 'commit-a', headSha: null })).toBe(
      'base-became-known',
    )
  })

  it('moves a page entry to the new key without changing it', () => {
    const started = startLoadMoreFilePage(initialFilePagesState, 'old-key').state
    const moved = moveFilePageEntry(started, 'old-key', 'new-key')
    expect(moved.entries['old-key']).toBeUndefined()
    expect(moved.entries['new-key']).toEqual({ nextPage: 4, loading: true, failure: null })
    expect(moveFilePageEntry(moved, 'missing', 'another')).toBe(moved)
    expect(moveFilePageEntry(moved, 'new-key', 'new-key')).toBe(moved)
  })
})
