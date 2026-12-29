import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import { makePullRequestListEntry } from '../support/pull-request-fixtures.ts'
import type { PullRequestListEntryOverrides } from '../support/pull-request-fixtures.ts'
import { closedBeforeThreadStarted, preferredBranchPullRequest } from '../../src/domain/branch-pull-request.ts'
import type { BranchPullRequest } from '../../src/domain/branch-pull-request.ts'

const candidate = (overrides: PullRequestListEntryOverrides, closedAt: string | null = null): BranchPullRequest => ({
  entry: makePullRequestListEntry(overrides),
  closedAt: closedAt === null ? null : DateTime.makeUnsafe(closedAt),
})

describe('preferredBranchPullRequest', () => {
  it('is nothing among no candidates', () => {
    expect(preferredBranchPullRequest([])).toBeNull()
  })

  it('is the newest open pull request, even when a closed one is newer', () => {
    const preferred = preferredBranchPullRequest([
      candidate({ number: 1, state: 'open', createdAt: '2026-12-01T09:00:00Z' }),
      candidate({ number: 3, state: 'closed', createdAt: '2026-12-10T09:00:00Z' }, '2026-12-11T09:00:00Z'),
      candidate({ number: 2, state: 'open', createdAt: '2026-12-05T09:00:00Z' }),
    ])
    expect(preferred?.entry.number).toBe(2)
  })

  it('is the newest of any state when none is open', () => {
    const preferred = preferredBranchPullRequest([
      candidate({ number: 1, state: 'merged', createdAt: '2026-12-01T09:00:00Z' }, '2026-12-02T09:00:00Z'),
      candidate({ number: 2, state: 'closed', createdAt: '2026-12-05T09:00:00Z' }, '2026-12-06T09:00:00Z'),
    ])
    expect(preferred?.entry.number).toBe(2)
  })
})

describe('closedBeforeThreadStarted', () => {
  const threadCreatedAtMillis = Date.UTC(2026, 11, 10, 9, 0, 0)

  it('is true for a pull request closed or merged before the thread was created', () => {
    expect(closedBeforeThreadStarted(candidate({ state: 'merged' }, '2026-12-09T09:00:00Z'), threadCreatedAtMillis)).toBe(true)
    expect(closedBeforeThreadStarted(candidate({ state: 'closed' }, '2026-12-01T09:00:00Z'), threadCreatedAtMillis)).toBe(true)
  })

  it('is false for an open one, and for one closed after the thread was created', () => {
    expect(closedBeforeThreadStarted(candidate({ state: 'open', createdAt: '2026-01-01T09:00:00Z' }), threadCreatedAtMillis)).toBe(false)
    expect(closedBeforeThreadStarted(candidate({ state: 'merged' }, '2026-12-11T09:00:00Z'), threadCreatedAtMillis)).toBe(false)
  })
})
