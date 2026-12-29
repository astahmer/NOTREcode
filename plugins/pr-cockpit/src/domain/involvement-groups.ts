import { pullRequestTargetKey, pullRequestTargetOf } from './pull-request-target.ts'
import type { PullRequestListEntry, ViewerInvolvement } from './pull-request.ts'

export interface InvolvementGroup {
  readonly involvement: ViewerInvolvement
  readonly title: string
  readonly entries: ReadonlyArray<PullRequestListEntry>
}

const involvementGroupOrder: ReadonlyArray<{ readonly involvement: ViewerInvolvement; readonly title: string }> = [
  { involvement: 'authored', title: 'Authored' },
  { involvement: 'review-requested', title: 'Review requested' },
  { involvement: 'other', title: 'Others' },
]

// oxlint-disable-next-line antislop/no-export-bag -- the involvement grouping domain: merge readiness, the list read and view and the involvement tests share ranking, merging list reads and grouping pull requests
export const involvementRank = (involvement: ViewerInvolvement): number => involvementGroupOrder.findIndex(group => group.involvement === involvement)

export const mergePullRequestReads = (entries: ReadonlyArray<PullRequestListEntry>): ReadonlyArray<PullRequestListEntry> => {
  const merged = new Map<string, PullRequestListEntry>()
  for (const entry of entries) {
    const key = pullRequestTargetKey(pullRequestTargetOf(entry))
    const held = merged.get(key)
    if (held === undefined || involvementRank(entry.involvement) < involvementRank(held.involvement)) {
      merged.set(key, entry)
    }
  }
  return [...merged.values()]
}

export const groupPullRequestsByInvolvement = (entries: ReadonlyArray<PullRequestListEntry>): ReadonlyArray<InvolvementGroup> =>
  involvementGroupOrder.flatMap(({ involvement, title }) => {
    const grouped = entries.filter(entry => entry.involvement === involvement)
    return grouped.length === 0 ? [] : [{ involvement, title, entries: grouped }]
  })
