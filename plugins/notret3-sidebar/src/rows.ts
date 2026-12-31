import { TextKit } from '@notrecode/runtime-contracts/text'
import { Schema } from 'effect'

/**
 * What the sidebar reads of `threads.list` and `threads.facts`, decoded here so the plugin does not import the threads
 * package: only the fields a row shows. The server answers more; the decode keeps these.
 */
export const ListedThread = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
  updatedAt: Schema.Number,
})
export type ListedThread = typeof ListedThread.Type

export const ThreadList = Schema.Struct({ threads: Schema.Array(ListedThread) })

export const RowFacts = Schema.Struct({
  thread: Schema.String,
  unread: Schema.Boolean,
  state: Schema.Literals(['idle', 'working', 'waiting', 'failed']),
  done: Schema.Boolean,
  snoozedUntil: Schema.NullOr(Schema.Number),
  settled: Schema.Boolean,
  host: Schema.String,
  model: Schema.String,
  /** Where the reader dragged it (`threads.mark { orderAt }`): it sorts as if last written then. Absent when never dragged. */
  orderAt: Schema.optionalKey(Schema.Number),
})
export type RowFacts = typeof RowFacts.Type

export const FactsList = Schema.Struct({ facts: Schema.Array(RowFacts) })

/** Where a row sits: the list itself, or one of the two folds at the sidebar's foot. */
export type Shelf = 'list' | 'snoozed' | 'settled'

/** The status at a row's top right, in t3code's words: a state when there is one, else the age of the last write. */
export type RowStatus =
  | { readonly _tag: 'state'; readonly label: string; readonly tone: 'success' | 'accent' | 'warning' | 'danger' }
  | { readonly _tag: 'age'; readonly label: string }

export interface SidebarRow {
  readonly id: string
  readonly title: string
  /** The project's folder name, or `''` for a thread with no folder. */
  readonly project: string
  readonly status: RowStatus
  /** Where it runs: the host's name, `This machine` when the server says none. */
  readonly host: string
  readonly model: string
  readonly unread: boolean
  readonly shelf: Shelf
  /** Where it sorts, newest first: where the reader dragged it, else its last write. */
  readonly rank: number
}

const folderName = (project: string | null) => (project === null ? '' : (project.replace(/\/+$/u, '').split('/').pop() ?? ''))

const statusOf = (facts: RowFacts | undefined, updatedAt: number, now: number): RowStatus => {
  if (facts?.state === 'working') return { _tag: 'state', label: 'Working', tone: 'accent' }
  if (facts?.state === 'waiting') return { _tag: 'state', label: 'Needs you', tone: 'warning' }
  if (facts?.state === 'failed') return { _tag: 'state', label: 'Failed', tone: 'danger' }
  if (facts?.done === true) return { _tag: 'state', label: 'Done', tone: 'success' }
  return { _tag: 'age', label: TextKit.age({ now, at: updatedAt, style: 'row' }) }
}

const shelfOf = (facts: RowFacts | undefined, now: number): Shelf => {
  if (facts === undefined) return 'list'
  if (facts.snoozedUntil !== null && facts.snoozedUntil > now) return 'snoozed'
  // A thread marked done stays in the list with its green Done; one only settled (quiet past the settle delay) folds away.
  if (facts.settled && !facts.done && facts.state === 'idle') return 'settled'
  return 'list'
}

/** The rows in the list's order (a dragged one where it was dropped, the others newest write first), each with its shelf. */
const sidebarRows = (input: {
  readonly threads: ReadonlyArray<ListedThread>
  readonly facts: ReadonlyArray<RowFacts>
  readonly now: number
}): ReadonlyArray<SidebarRow> => {
  const byThread = new Map(input.facts.map(facts => [facts.thread, facts]))
  const rankOf = (thread: ListedThread) => byThread.get(thread.id)?.orderAt ?? thread.updatedAt

  return [...input.threads]
    .sort((left, right) => rankOf(right) - rankOf(left))
    .map(thread => {
      const facts = byThread.get(thread.id)

      return {
        id: thread.id,
        title: thread.title === '' ? 'New thread' : thread.title,
        project: folderName(thread.project),
        status: statusOf(facts, thread.updatedAt, input.now),
        host: facts === undefined || facts.host === '' ? 'This machine' : facts.host,
        model: facts?.model ?? '',
        unread: facts?.unread ?? false,
        shelf: shelfOf(facts, input.now),
        rank: rankOf(thread),
      }
    })
}

/** The rows a search keeps: every word of the query in the title or the project, case folded. */
const matching = (rows: ReadonlyArray<SidebarRow>, query: string): ReadonlyArray<SidebarRow> => {
  const words = query
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')
  if (words.length === 0) return rows
  return rows.filter(row => {
    const text = `${row.title} ${row.project}`.toLowerCase()
    return words.every(word => text.includes(word))
  })
}

/** The rows the filter button keeps: those that want a look (unread, working, waiting or failed). */
const wantingALook = (row: SidebarRow) => row.unread || (row.status._tag === 'state' && row.status.label !== 'Done')

/**
 * The `orderAt` that puts `dragged` where `order` (the shown rows, top first, `dragged` already moved) has it: halfway
 * between its new neighbours' ranks, one millisecond past the only one at an end. `null` when it has no neighbour or is
 * not in the order. t3code keeps the same thing as an order key per thread (`thread.active.reorder`).
 */
const rankBetween = (input: { readonly order: ReadonlyArray<SidebarRow>; readonly dragged: string }): number | null => {
  const at = input.order.findIndex(row => row.id === input.dragged)
  if (at === -1) return null
  const above = input.order[at - 1]
  const below = input.order[at + 1]
  if (above !== undefined && below !== undefined) return (above.rank + below.rank) / 2
  if (above !== undefined) return above.rank - 1
  if (below !== undefined) return below.rank + 1

  return null
}

/** The sidebar's rows: built from the list and its facts, narrowed by the search, and the ones that want a look. */
export class SidebarRows {
  static readonly of = sidebarRows
  static readonly matching = matching
  static readonly wantingALook = wantingALook
  static readonly rankBetween = rankBetween
}
