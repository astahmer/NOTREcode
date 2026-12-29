import { Schema } from 'effect'
import { repositoryKey } from './forge-repository.ts'
import { involvementRank } from './involvement-groups.ts'
import type { PullRequestListEntry } from './pull-request.ts'

// oxlint-disable-next-line antislop/no-export-bag -- the merge readiness ordering: the list read, params, view and message plus the merge readiness tests share readiness tiers, authored urgency, sort schema and sorting
export const mergeReadinessTier = (entry: PullRequestListEntry): 1 | 2 | 3 | 4 | 5 => {
  if (entry.state !== 'open') {
    return 4
  }
  if (entry.mergeability === 'conflicting') {
    return 5
  }
  if (entry.isDraft || entry.checksState !== 'passing') {
    return 3
  }
  return entry.reviewDecision === 'approved' ? 1 : 2
}

export const authoredUrgencyTier = (entry: PullRequestListEntry): 1 | 2 | 3 | 4 | 5 | 6 | 7 => {
  if (entry.state !== 'open') {
    return 7
  }
  if (entry.mergeability === 'conflicting') {
    return 1
  }
  if (entry.reviewDecision === 'changes-requested') {
    return 2
  }
  if (entry.checksState === 'failing') {
    return 3
  }
  if (entry.isDraft) {
    return 4
  }
  return entry.checksState === 'passing' && entry.reviewDecision === 'approved' ? 6 : 5
}

export const PullRequestSort = Schema.Literals(['merge-readiness', 'blocked-on-me', 'recently-updated', 'newest', 'oldest', 'largest', 'smallest'])
export type PullRequestSort = typeof PullRequestSort.Type

type PullRequestComparator = (left: PullRequestListEntry, right: PullRequestListEntry) => number

const byRecentlyUpdated: PullRequestComparator = (left, right) => right.updatedAt.epochMilliseconds - left.updatedAt.epochMilliseconds

const byOldest: PullRequestComparator = (left, right) => left.createdAt.epochMilliseconds - right.createdAt.epochMilliseconds

const changedLinesOf = (entry: PullRequestListEntry): number | null =>
  entry.changeSize === null ? null : entry.changeSize.additions + entry.changeSize.deletions

const byChangedLines =
  (direction: 1 | -1): PullRequestComparator =>
  (left, right) => {
    const leftLines = changedLinesOf(left)
    const rightLines = changedLinesOf(right)
    if (leftLines === null || rightLines === null) {
      return Number(leftLines === null) - Number(rightLines === null)
    }
    return direction * (leftLines - rightLines)
  }

const bySmallest = byChangedLines(1)

const byLargest = byChangedLines(-1)

const byMergeReadiness: PullRequestComparator = (left, right) => mergeReadinessTier(left) - mergeReadinessTier(right) || bySmallest(left, right)

const blockedOnMeTier = (entry: PullRequestListEntry): number => {
  switch (entry.involvement) {
    case 'authored':
      return authoredUrgencyTier(entry)
    case 'review-requested':
      return entry.state === 'open' ? 1 : 2
    case 'other':
      return 1
  }
}

const byBlockedOnMe: PullRequestComparator = (left, right) =>
  involvementRank(left.involvement) - involvementRank(right.involvement) || blockedOnMeTier(left) - blockedOnMeTier(right)

const byRepositoryThenNumber: PullRequestComparator = (left, right) =>
  repositoryKey(left.repository).localeCompare(repositoryKey(right.repository)) || left.number - right.number

const pullRequestComparators = {
  'merge-readiness': byMergeReadiness,
  'blocked-on-me': byBlockedOnMe,
  'recently-updated': byRecentlyUpdated,
  newest: (left, right) => byOldest(right, left),
  oldest: byOldest,
  largest: byLargest,
  smallest: bySmallest,
} as const satisfies Readonly<Record<PullRequestSort, PullRequestComparator>>

export const sortPullRequests = (entries: ReadonlyArray<PullRequestListEntry>, sort: PullRequestSort): ReadonlyArray<PullRequestListEntry> => {
  const compare = pullRequestComparators[sort]
  return entries.toSorted((left, right) => compare(left, right) || byRecentlyUpdated(left, right) || byRepositoryThenNumber(left, right))
}
