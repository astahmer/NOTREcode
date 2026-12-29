import type { DateTime } from 'effect'
import type { PullRequestListEntry } from './pull-request.ts'

export interface BranchPullRequest {
  readonly entry: PullRequestListEntry
  readonly closedAt: DateTime.Utc | null
}

const newestFirst = (left: BranchPullRequest, right: BranchPullRequest) => right.entry.createdAt.epochMilliseconds - left.entry.createdAt.epochMilliseconds

export const preferredBranchPullRequest = (candidates: ReadonlyArray<BranchPullRequest>): BranchPullRequest | null => {
  const [newestOpen] = candidates.filter(candidate => candidate.entry.state === 'open').toSorted(newestFirst)
  return newestOpen ?? candidates.toSorted(newestFirst)[0] ?? null
}

export const closedBeforeThreadStarted = (candidate: BranchPullRequest, threadCreatedAtMillis: number): boolean =>
  candidate.entry.state !== 'open' && candidate.closedAt !== null && candidate.closedAt.epochMilliseconds < threadCreatedAtMillis
