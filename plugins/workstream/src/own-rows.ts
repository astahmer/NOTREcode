import type { BoardRow } from './contracts.ts'
import type { SourceRow, WorkSource, WorkState } from './sources.ts'

/** Workstream's own two sources of the joined list (`sources.ts`): the checklist items of the work files, and the asks. */
export const ownSources = {
  item: { id: 'work-file', title: 'Work file', icon: 'file', watch: null },
  ask: { id: 'ask', title: 'Ask', icon: 'chat', watch: null },
} as const satisfies Record<BoardRow['kind'], WorkSource>

const states = { queued: 'to-do', 'in-progress': 'active', built: 'review', landed: 'done', closed: 'done' } as const satisfies Record<
  BoardRow['stage'],
  WorkState
>
const words = { queued: 'Queued', 'in-progress': 'In progress', built: 'Built', landed: 'Landed', closed: 'Closed' } as const satisfies Record<
  BoardRow['stage'],
  string
>

/** A board row's place in the joined list, and its own word for it: a declined ask is dropped, any other closed one done. */
const ownState = (row: Pick<BoardRow, 'stage' | 'state' | 'attention'>): Pick<SourceRow, 'state' | 'word'> => {
  if (row.state === 'declined') return { state: 'dropped', word: 'Declined' }
  return { state: states[row.stage], word: row.attention === null ? words[row.stage] : 'Waiting for an answer' }
}

/** When a row last moved: its newest commit, else when its line was written, else the handoff it missed; null when none is known. */
const ownDate = (row: Pick<BoardRow, 'commits' | 'writtenAt' | 'stalled'>): number | null => {
  const newest = row.commits.reduce<number | null>((at, commit) => (commit.at === null ? at : Math.max(at ?? 0, commit.at)), null)
  return newest ?? row.writtenAt ?? row.stalled?.since ?? null
}

/** A row's plan, else its ledger file, within its project (two projects share paths): what its rank and Related count in. */
export const rankGroupOf = (row: Pick<BoardRow, 'project' | 'plan' | 'path'>) => `${row.project}:${row.plan?.id ?? row.path}`

export const ownRow = (row: BoardRow): SourceRow => ({
  id: row.key,
  ref: row.id,
  title: row.title,
  ...ownState(row),
  attention: row.attention === null ? null : 'Needs your decision',
  owner: row.threads[0]?.title ?? null,
  at: ownDate(row),
  open: { kind: 'workstream.work', params: { item: row.key } },
  // Only what is queued has an order a person sets: its line in its plan.
  ...(row.stage === 'queued' ? { place: { in: rankGroupOf(row), at: row.line } } : {}),
})
