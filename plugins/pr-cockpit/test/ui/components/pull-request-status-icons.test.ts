import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestListEntry } from '../../support/pull-request-fixtures.ts'
import { checksStateLabel, conflictLabelOf, pullRequestDisplayState, reviewDecisionLabel } from '../../../src/ui/components/pull-request-status-icons.ts'

describe('pull request status labels', () => {
  it('shows a draft as its own state, apart from open, closed and merged', () => {
    expect(pullRequestDisplayState(makePullRequestListEntry())).toBe('open')
    expect(pullRequestDisplayState(makePullRequestListEntry({ isDraft: true }))).toBe('draft')
    expect(pullRequestDisplayState(makePullRequestListEntry({ state: 'closed', isDraft: true }))).toBe('closed')
    expect(pullRequestDisplayState(makePullRequestListEntry({ state: 'merged' }))).toBe('merged')
  })

  it('names each checks state, and nothing when no check ran', () => {
    expect(checksStateLabel('passing')).toBe('All checks have passed')
    expect(checksStateLabel('failing')).toBe('Some checks were not successful')
    expect(checksStateLabel('pending')).toBe("Some checks haven't completed yet")
    expect(checksStateLabel('none')).toBeNull()
  })

  it('names each review decision, and nothing when the repository requires no review', () => {
    expect(reviewDecisionLabel('approved')).toBe('Approved')
    expect(reviewDecisionLabel('changes-requested')).toBe('Changes requested')
    expect(reviewDecisionLabel('review-required')).toBe('Awaiting review')
    expect(reviewDecisionLabel('none')).toBeNull()
  })

  it('marks a conflict with the base branch only while the pull request can still merge', () => {
    expect(conflictLabelOf(makePullRequestListEntry({ mergeability: 'conflicting', baseBranch: 'release' }))).toBe('Conflicts with release')
    expect(conflictLabelOf(makePullRequestListEntry({ mergeability: 'conflicting', state: 'closed' }))).toBeNull()
    expect(conflictLabelOf(makePullRequestListEntry({ mergeability: 'unknown' }))).toBeNull()
  })
})
