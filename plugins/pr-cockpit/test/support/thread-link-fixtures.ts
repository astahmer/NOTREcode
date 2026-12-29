import { DateTime } from 'effect'
import { PullRequestSnapshot, ThreadId, ThreadPullRequestLink } from '../../src/domain/thread-pull-request-link.ts'
import { makePullRequestTarget } from './pull-request-fixtures.ts'

export type PullRequestSnapshotOverrides = Partial<Omit<PullRequestSnapshot, 'updatedAt' | 'closedAt' | 'syncedAt'>> & {
  readonly updatedAt?: string
  readonly closedAt?: string | null
  readonly syncedAt?: string
}

export const makePullRequestSnapshot = (overrides: PullRequestSnapshotOverrides = {}): PullRequestSnapshot => {
  const { updatedAt = '2026-12-13T10:00:00Z', closedAt = null, syncedAt = '2026-12-13T12:00:00Z', ...fields } = overrides
  return PullRequestSnapshot.make({
    title: 'Add the merge queue',
    state: 'open',
    isDraft: false,
    author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
    headBranch: 'feature-1',
    baseBranch: 'main',
    checksState: 'none',
    reviewDecision: 'none',
    mergeability: 'mergeable',
    headSha: 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4',
    changeSize: null,
    merge: {
      status: 'clean',
      allowedMergeMethods: ['squash'],
      defaultMergeMethod: 'squash',
      viewerPermissions: ['merge', 'ready', 'close', 'reopen'],
      autoMergeAllowed: true,
    },
    ...fields,
    updatedAt: DateTime.makeUnsafe(updatedAt),
    closedAt: closedAt === null ? null : DateTime.makeUnsafe(closedAt),
    syncedAt: DateTime.makeUnsafe(syncedAt),
  })
}

const FIXTURE_THREAD_ID = ThreadId.make('thread-1')

export interface ThreadPullRequestLinkOverrides {
  readonly threadId?: string
  readonly number?: number
  readonly source?: ThreadPullRequestLink['source']
  readonly linkedAt?: string
  readonly snapshot?: PullRequestSnapshot | null
}

export const makeThreadPullRequestLink = (overrides: ThreadPullRequestLinkOverrides = {}): ThreadPullRequestLink => {
  const pullRequest = makePullRequestTarget(overrides.number ?? 1)
  return ThreadPullRequestLink.make({
    threadId: ThreadId.make(overrides.threadId ?? FIXTURE_THREAD_ID),
    pullRequest,
    url: `https://${pullRequest.host}/${pullRequest.repository}/pull/${pullRequest.number}`,
    source: overrides.source ?? 'manual',
    linkedAt: DateTime.makeUnsafe(overrides.linkedAt ?? '2026-12-13T09:00:00Z'),
    snapshot: overrides.snapshot === undefined ? makePullRequestSnapshot() : overrides.snapshot,
  })
}

/** A snapshot saved before `autoMergeAllowed` existed, as master's JSON wrote it. */
export const legacyPullRequestSnapshotJson = (options: { readonly updatedAt?: string; readonly syncedAt?: string } = {}): string =>
  JSON.stringify({
    title: 'Add the merge queue',
    state: 'open',
    isDraft: false,
    author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
    headBranch: 'feature-1',
    baseBranch: 'main',
    checksState: 'none',
    reviewDecision: 'none',
    mergeability: 'mergeable',
    headSha: 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4',
    changeSize: null,
    merge: {
      status: 'clean',
      allowedMergeMethods: ['squash'],
      defaultMergeMethod: 'squash',
      viewerPermissions: ['merge', 'ready', 'close', 'reopen'],
    },
    updatedAt: options.updatedAt ?? '2026-12-13T10:00:00.000Z',
    closedAt: null,
    syncedAt: options.syncedAt ?? '2026-12-13T12:00:00.000Z',
  })
