import { Kernel } from '@notrecode/kernel/kernel-service'
import { WorkSources, type SourceRow, type WorkState } from '@notrecode/workstream/sources'
import { Effect } from 'effect'
import { backlogList, backlogReorder, backlogWatch, type ColumnCategory, type Item } from './contracts.ts'

const states = { backlog: 'to-do', todo: 'to-do', doing: 'active', review: 'review', done: 'done', dropped: 'dropped' } as const satisfies Record<
  ColumnCategory,
  WorkState
>

const attentionWords = {
  none: null,
  'needs-input': 'Needs an answer',
  blocked: 'Blocked',
  review: 'Needs your review',
  tracker: 'Changed in its tracker',
} as const satisfies Record<Item['attention'], string | null>

const isClosed = (category: ColumnCategory | undefined) => category === 'done' || category === 'dropped'

/** Who has it: the assignee, else a person or an agent holding the claim; a shared task's own hold names nobody. */
const ownerOf = (item: Item) => {
  const holder = item.assignee ?? (item.claim?.holder.kind === 'automation' ? null : item.claim?.holder)
  return holder?.id.replace(/^agent:/u, '') ?? null
}

/**
 * The backlog's items in the joined work list. Read through `backlog.list`, so another board behind that operation and
 * whatever a member may not see both hold here. A board too long for one answer gives its open items first.
 */
const read = Effect.gen(function* () {
  const kernel = yield* Kernel
  const board = yield* kernel.invoke(backlogList, {})
  const columns = new Map(board.columns.map(column => [column.id, column]))
  const closed = (item: Item) => isClosed(columns.get(item.status)?.category)
  const open = board.columns.filter(column => !isClosed(column.category)).map(column => column.id)
  const opened = board.more === true && open.length > 0 ? yield* kernel.invoke(backlogList, { status: open }) : board
  const items = [...opened.items.filter(item => !closed(item)), ...board.items.filter(closed)]
  // The board's own manual order: an item nobody placed reads after its priority, as `backlog.list` answers.
  const places = new Map(items.toSorted((left, right) => left.rank - right.rank).map((item, index) => [item.id, index]))

  return {
    more: board.more === true,
    rows: items.map((item): SourceRow => {
      const column = columns.get(item.status)
      const state = states[column?.category ?? 'backlog']
      return {
        id: item.id,
        ref: `b:${item.id}`,
        title: item.title,
        state,
        word: column?.name ?? item.status,
        attention: isClosed(column?.category) ? null : attentionWords[item.attention],
        owner: ownerOf(item),
        at: item.updatedAt,
        open: { kind: 'backlog.board', params: { item: item.id } },
        ...(state === 'to-do' ? { place: { in: `backlog:${item.status}`, at: places.get(item.id) ?? 0 } } : {}),
      }
    }),
  }
})

export const backlogWorkSource = WorkSources.defineWorkSource({
  source: { id: 'backlog', title: 'Backlog', icon: 'kanban', watch: backlogWatch.id, reorder: backlogReorder.id },
  read,
})
