import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestSnapshot, ThreadId, ThreadPullRequestLink } from '../../domain/thread-pull-request-link.ts'

const MINUTE_MILLIS = 60_000
const HOUR_MILLIS = 60 * MINUTE_MILLIS

const QUIET_PULL_REQUEST_REFRESH_MILLIS = 5 * MINUTE_MILLIS
const RECENT_PULL_REQUEST_WINDOW_MILLIS = 30 * MINUTE_MILLIS
const CLOSED_PULL_REQUEST_FOLLOW_MILLIS = 24 * HOUR_MILLIS

const QUIET_THREAD_LOOKUP_MILLIS = 30 * MINUTE_MILLIS
const ACTIVE_THREAD_WINDOW_MILLIS = 24 * HOUR_MILLIS

// oxlint-disable-next-line antislop/no-export-bag -- the sweep schedule seam: the thread link sweep and its schedule tests share the snapshot, branch lookup and due work timing helpers
export const nextSnapshotRefreshAtMillis = (snapshot: PullRequestSnapshot | null, nowMillis: number): number | null => {
  if (snapshot === null) {
    return nowMillis
  }
  if (snapshot.state === 'merged') {
    return null
  }
  if (
    snapshot.state === 'closed' &&
    (snapshot.closedAt?.epochMilliseconds ?? snapshot.updatedAt.epochMilliseconds) + CLOSED_PULL_REQUEST_FOLLOW_MILLIS <= nowMillis
  ) {
    return null
  }
  const recentlyUpdated = nowMillis - snapshot.updatedAt.epochMilliseconds < RECENT_PULL_REQUEST_WINDOW_MILLIS
  return snapshot.syncedAt.epochMilliseconds + (recentlyUpdated ? MINUTE_MILLIS : QUIET_PULL_REQUEST_REFRESH_MILLIS)
}

export const nextBranchLookupAtMillis = (thread: { readonly updatedAtMillis: number }, lastLookupAtMillis: number | undefined, nowMillis: number): number => {
  if (lastLookupAtMillis === undefined) {
    return nowMillis
  }
  const active = nowMillis - thread.updatedAtMillis < ACTIVE_THREAD_WINDOW_MILLIS
  return lastLookupAtMillis + (active ? MINUTE_MILLIS : QUIET_THREAD_LOOKUP_MILLIS)
}

export interface SweepThread {
  readonly id: ThreadId
  readonly project: string | null
  readonly updatedAtMillis: number
}

export interface DueSweepWork {
  readonly snapshotRefreshes: ReadonlyArray<PullRequestTarget>
  readonly branchLookups: ReadonlyArray<ThreadId>
}

export const dueSweepWork = (input: {
  readonly links: ReadonlyArray<Pick<ThreadPullRequestLink, 'pullRequest' | 'snapshot'>>
  readonly threads: ReadonlyArray<SweepThread>
  readonly lastBranchLookups: ReadonlyMap<ThreadId, number>
  readonly nowMillis: number
}): DueSweepWork => {
  const due = new Map<string, PullRequestTarget>()
  for (const link of input.links) {
    const next = nextSnapshotRefreshAtMillis(link.snapshot, input.nowMillis)
    if (next !== null && next <= input.nowMillis) {
      due.set(pullRequestTargetKey(link.pullRequest), link.pullRequest)
    }
  }
  const branchLookups = input.threads
    .filter(thread => thread.project !== null && nextBranchLookupAtMillis(thread, input.lastBranchLookups.get(thread.id), input.nowMillis) <= input.nowMillis)
    .map(thread => thread.id)
  return { snapshotRefreshes: [...due.values()], branchLookups }
}
