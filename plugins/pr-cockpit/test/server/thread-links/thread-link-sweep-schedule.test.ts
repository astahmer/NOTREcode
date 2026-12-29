import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makePullRequestSnapshot, makeThreadPullRequestLink } from '../../support/thread-link-fixtures.ts'
import { dueSweepWork, nextBranchLookupAtMillis, nextSnapshotRefreshAtMillis } from '../../../src/server/thread-links/thread-link-sweep-schedule.ts'

const at = (iso: string) => Date.parse(iso)
const MINUTE = 60_000

describe('nextSnapshotRefreshAtMillis', () => {
  const now = at('2026-12-13T12:00:00Z')

  it('reads a pull request never read at once', () => {
    expect(nextSnapshotRefreshAtMillis(null, now)).toBe(now)
  })

  it('reads an open pull request updated in the last 30 minutes every minute', () => {
    const snapshot = makePullRequestSnapshot({ updatedAt: '2026-12-13T11:45:00Z', syncedAt: '2026-12-13T11:59:30Z' })
    expect(nextSnapshotRefreshAtMillis(snapshot, now)).toBe(at('2026-12-13T12:00:30Z'))
  })

  it('reads a quieter open pull request every 5 minutes', () => {
    const snapshot = makePullRequestSnapshot({ updatedAt: '2026-12-13T09:00:00Z', syncedAt: '2026-12-13T11:58:00Z' })
    expect(nextSnapshotRefreshAtMillis(snapshot, now)).toBe(at('2026-12-13T12:03:00Z'))
  })

  it('never reads a merged pull request again', () => {
    const snapshot = makePullRequestSnapshot({ state: 'merged', updatedAt: '2026-12-13T11:59:00Z', closedAt: '2026-12-13T11:59:00Z' })
    expect(nextSnapshotRefreshAtMillis(snapshot, now)).toBeNull()
  })

  it('reads a closed pull request for 24 hours after it closed, then stops', () => {
    const recent = makePullRequestSnapshot({
      state: 'closed',
      updatedAt: '2026-12-13T08:00:00Z',
      closedAt: '2026-12-13T08:00:00Z',
      syncedAt: '2026-12-13T11:00:00Z',
    })
    expect(nextSnapshotRefreshAtMillis(recent, now)).toBe(at('2026-12-13T11:05:00Z'))

    const old = makePullRequestSnapshot({
      state: 'closed',
      updatedAt: '2026-12-12T11:00:00Z',
      closedAt: '2026-12-12T11:00:00Z',
      syncedAt: '2026-12-13T11:00:00Z',
    })
    expect(nextSnapshotRefreshAtMillis(old, now)).toBeNull()
  })
})

describe('nextBranchLookupAtMillis', () => {
  const now = at('2026-12-13T12:00:00Z')

  it('looks a thread’s branch up at once the first time', () => {
    expect(nextBranchLookupAtMillis({ updatedAtMillis: at('2026-12-01T09:00:00Z') }, undefined, now)).toBe(now)
  })

  it('looks again every minute for a thread active in the last 24 hours, every 30 minutes otherwise', () => {
    const lastLookup = at('2026-12-13T11:59:00Z')
    expect(nextBranchLookupAtMillis({ updatedAtMillis: at('2026-12-13T02:00:00Z') }, lastLookup, now)).toBe(lastLookup + MINUTE)
    expect(nextBranchLookupAtMillis({ updatedAtMillis: at('2026-12-12T11:00:00Z') }, lastLookup, now)).toBe(lastLookup + 30 * MINUTE)
  })
})

describe('dueSweepWork', () => {
  const now = at('2026-12-13T12:00:00Z')
  const thread = (id: string, overrides: Partial<{ project: string | null; updatedAtMillis: number }> = {}) => ({
    id: ThreadId.make(id),
    project: '/work/octo-repo',
    updatedAtMillis: at('2026-12-13T11:00:00Z'),
    ...overrides,
  })

  it('reads each due pull request once, however many threads link it, and skips the ones not due', () => {
    const fresh = makePullRequestSnapshot({ updatedAt: '2026-12-13T09:00:00Z', syncedAt: '2026-12-13T11:59:00Z' })
    const work = dueSweepWork({
      links: [
        makeThreadPullRequestLink({ threadId: 'thread-1', number: 1, snapshot: null }),
        makeThreadPullRequestLink({ threadId: 'thread-2', number: 1, snapshot: null }),
        makeThreadPullRequestLink({ threadId: 'thread-1', number: 2, snapshot: fresh }),
      ],
      threads: [],
      lastBranchLookups: new Map(),
      nowMillis: now,
    })

    expect(work.snapshotRefreshes).toEqual([makePullRequestTarget(1)])
  })

  it('looks up the branches of due threads that have a project, and skips the others', () => {
    const work = dueSweepWork({
      links: [],
      threads: [
        thread('looked-just-now'),
        thread('never-looked'),
        thread('no-project', { project: null }),
        thread('quiet', { updatedAtMillis: at('2026-12-01T09:00:00Z') }),
      ],
      lastBranchLookups: new Map([
        [ThreadId.make('looked-just-now'), at('2026-12-13T11:59:30Z')],
        [ThreadId.make('quiet'), at('2026-12-13T11:40:00Z')],
      ]),
      nowMillis: now,
    })

    expect(work.branchLookups).toEqual(['never-looked'])
  })
})
