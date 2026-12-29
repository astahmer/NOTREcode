import { Option, Schema } from 'effect'
import type { Column, Item, Priority } from './contracts.ts'

/**
 * How the board shows its items (plugins/backlog/README.md): Linear's layouts, grouping, ordering and display
 * options, plus dshfiles' feed, as one value the URL carries. Pure: the web board, the TUI and tests read the same
 * groups from the same items.
 */

const Layout = Schema.Literals(['board', 'list', 'feed'])
type Layout = typeof Layout.Type

const GroupBy = Schema.Literals(['status', 'priority', 'assignee', 'label', 'parent', 'none'])
type GroupBy = typeof GroupBy.Type

const OrderBy = Schema.Literals(['manual', 'priority', 'created', 'updated', 'due'])
type OrderBy = typeof OrderBy.Type

/** What a card or row shows beside its title (Linear's "display properties"). */
const DisplayProperty = Schema.Literals(['id', 'priority', 'assignee', 'project', 'labels', 'estimate', 'due', 'subs'])
type DisplayProperty = typeof DisplayProperty.Type

export const BoardView = Schema.Struct({
  layout: Layout,
  group: GroupBy,
  order: OrderBy,
  /** Reverse the order; manual order has no reverse, as in Linear. */
  desc: Schema.Boolean,
  props: Schema.Array(DisplayProperty),
  /** Draw groups with no item. A status board always draws its columns: they are drop targets. */
  empty: Schema.Boolean,
  /** Show sub-items; off shows only top-level items. */
  subs: Schema.Boolean,
  /** Only items asking for a person. */
  attention: Schema.Boolean,
  priorities: Schema.Array(Schema.String),
  assignees: Schema.Array(Schema.String),
  labels: Schema.Array(Schema.String),
  statuses: Schema.Array(Schema.String),
  /** One project's items, by its folder; `none` keeps the items of no project, '' every item. */
  project: Schema.String,
  search: Schema.String,
})
export type BoardView = typeof BoardView.Type

const defaultProps: ReadonlyArray<DisplayProperty> = ['id', 'priority', 'assignee', 'project', 'labels', 'estimate', 'due', 'subs']

const defaultView: BoardView = {
  layout: 'board',
  group: 'status',
  order: 'manual',
  desc: false,
  props: defaultProps,
  empty: false,
  subs: true,
  attention: false,
  priorities: [],
  assignees: [],
  labels: [],
  statuses: [],
  project: '',
  search: '',
}

/** The URL parameters a view is written as (`p.backlog.board.<name>`): every one optional, absent means the default. */
const viewParamNames = [
  'layout',
  'group',
  'order',
  'desc',
  'props',
  'empty',
  'subs',
  'filter',
  'priority',
  'assignee',
  'label',
  'status',
  'project',
  'q',
] as const
type ViewParams = Partial<Record<(typeof viewParamNames)[number], string>>

const list = (text: string | undefined) =>
  text === undefined || text === ''
    ? []
    : text
        .split(',')
        .map(each => each.trim())
        .filter(each => each !== '')
const pick = <A extends string>(schema: Schema.Codec<A>, text: string | undefined, fallback: A): A =>
  Option.getOrElse(Schema.decodeUnknownOption(schema)(text), () => fallback)

/** The view a link names; a value this build does not know falls back to the default, so an old link still opens. */
const viewFromParams = (params: ViewParams): BoardView => ({
  layout: pick(Layout, params.layout, defaultView.layout),
  group: pick(GroupBy, params.group, defaultView.group),
  order: pick(OrderBy, params.order, defaultView.order),
  desc: params.desc === '1',
  props: params.props === undefined ? defaultProps : list(params.props).flatMap(each => Option.toArray(Schema.decodeUnknownOption(DisplayProperty)(each))),
  empty: params.empty === '1',
  subs: params.subs !== '0',
  attention: params.filter === 'attention',
  priorities: list(params.priority),
  assignees: list(params.assignee),
  labels: list(params.label),
  statuses: list(params.status),
  project: params.project ?? '',
  search: params.q ?? '',
})

/** The parameters a view writes; a default writes '' (the URL drops it), so a plain board keeps a clean address. */
const viewToParams = (view: BoardView) =>
  ({
    layout: view.layout === defaultView.layout ? '' : view.layout,
    group: view.group === defaultView.group ? '' : view.group,
    order: view.order === defaultView.order ? '' : view.order,
    desc: view.desc ? '1' : '',
    props: view.props.join(',') === defaultProps.join(',') ? '' : view.props.length === 0 ? 'none' : view.props.join(','),
    empty: view.empty ? '1' : '',
    subs: view.subs ? '' : '0',
    filter: view.attention ? 'attention' : '',
    priority: view.priorities.join(','),
    assignee: view.assignees.join(','),
    label: view.labels.join(','),
    status: view.statuses.join(','),
    project: view.project,
    q: view.search,
  }) satisfies Required<ViewParams>

const priorityOrder: ReadonlyArray<Priority> = ['urgent', 'high', 'medium', 'low', 'none']
const decodePriority = Schema.decodeUnknownOption(Schema.Literals(['urgent', 'high', 'medium', 'low', 'none']))
const priorityRank = (priority: Priority) => priorityOrder.indexOf(priority)

/** The project filter's value for the items of no project; a folder is an absolute path, so none is ever called this. */
const noProject = 'none'

/** Linear's priority menu keys: 0 none, 1 urgent … 4 low. */
const priorityKeys: ReadonlyArray<Priority> = ['none', 'urgent', 'high', 'medium', 'low']

const matches = (view: BoardView, item: Item) => {
  if (view.attention && item.attention === 'none') return false
  if (!view.subs && item.parent !== null) return false
  if (view.priorities.length > 0 && !view.priorities.includes(item.priority)) return false
  if (view.assignees.length > 0 && !view.assignees.includes(item.assignee?.id ?? 'none')) return false
  if (view.labels.length > 0 && !item.tags.some(tag => view.labels.includes(tag))) return false
  if (view.statuses.length > 0 && !view.statuses.includes(item.status)) return false
  if (view.project !== '' && view.project !== (item.project ?? noProject)) return false
  const search = view.search.trim().toLowerCase()
  return search === '' || item.title.toLowerCase().includes(search) || `b:${item.id}`.includes(search) || item.body.toLowerCase().includes(search)
}

const byDue = (left: Item, right: Item) => (left.dueOn ?? '9999-99-99').localeCompare(right.dueOn ?? '9999-99-99')

const comparator = (view: BoardView) => {
  const recency = (left: Item, right: Item) => right.updatedAt - left.updatedAt
  const base = {
    manual: (left: Item, right: Item) => left.rank - right.rank || priorityRank(left.priority) - priorityRank(right.priority) || recency(left, right),
    priority: (left: Item, right: Item) => priorityRank(left.priority) - priorityRank(right.priority) || recency(left, right),
    created: (left: Item, right: Item) => right.createdAt - left.createdAt,
    updated: recency,
    due: (left: Item, right: Item) => byDue(left, right) || priorityRank(left.priority) - priorityRank(right.priority),
  }[view.order]
  return view.desc && view.order !== 'manual' ? (left: Item, right: Item) => base(right, left) : base
}

/** One group: its key (what a drop into it sets), its heading, its items in order, and their estimate total. */
export interface Group {
  readonly key: string
  readonly title: string
  readonly items: ReadonlyArray<Item>
  readonly estimate: number
  /** Folded by the person: its header and count stay, its items are not drawn. */
  readonly collapsed: boolean
}

const none = '__none'

const keysOf = (group: GroupBy, item: Item): ReadonlyArray<string> => {
  if (group === 'status') return [item.status]
  if (group === 'priority') return [item.priority]
  if (group === 'assignee') return [item.assignee?.id ?? none]
  if (group === 'label') return item.tags.length === 0 ? [none] : item.tags
  if (group === 'parent') return [item.parent ?? none]
  return ['all']
}

const groupKeys = (view: BoardView, columns: ReadonlyArray<Column>, all: ReadonlyArray<Item>): ReadonlyArray<{ key: string; title: string }> => {
  const distinct = (values: ReadonlyArray<string>) => [...new Set(values)].toSorted((left, right) => left.localeCompare(right))
  const titleOf = new Map(all.map(item => [item.id, item.title]))
  if (view.group === 'status') return columns.map(column => ({ key: column.id, title: column.name }))
  if (view.group === 'priority')
    return priorityOrder.map(priority => ({ key: priority, title: priority === 'none' ? 'No priority' : priority[0]?.toUpperCase() + priority.slice(1) }))
  if (view.group === 'assignee')
    return [
      ...distinct(all.flatMap(item => (item.assignee === null ? [] : [item.assignee.id]))).map(key => ({ key, title: key })),
      { key: none, title: 'No assignee' },
    ]
  if (view.group === 'label') return [...distinct(all.flatMap(item => item.tags)).map(key => ({ key, title: key })), { key: none, title: 'No label' }]
  if (view.group === 'parent')
    return [
      ...distinct(all.flatMap(item => (item.parent === null ? [] : [item.parent]))).map(key => ({ key, title: `b:${key} ${titleOf.get(key) ?? ''}`.trim() })),
      { key: none, title: 'No parent' },
    ]
  return [{ key: 'all', title: 'All items' }]
}

/**
 * The groups a view draws, in order: status follows the board's columns, priority urgent → none, the others by name
 * with their "No …" group last. An item with several labels sits in each of its labels' groups, as in Linear. A status
 * board keeps every column (each takes a drop); otherwise an empty group is drawn only with `empty`.
 */
const viewGroups = (
  view: BoardView,
  columns: ReadonlyArray<Column>,
  items: ReadonlyArray<Item>,
  /** The groups this panel folded (Linear's hidden columns): a panel's own state, never the link's (plugin rule 7). */
  folded: ReadonlyArray<string> = [],
): ReadonlyArray<Group> => {
  const shown = items.filter(item => matches(view, item)).toSorted(comparator(view))
  const keepEmpty = view.empty || (view.group === 'status' && view.layout === 'board')
  return groupKeys(view, columns, items).flatMap(({ key, title }) => {
    const inGroup = shown.filter(item => keysOf(view.group, item).includes(key))
    if (inGroup.length === 0 && !keepEmpty) return []
    return [{ key, title, items: inGroup, estimate: inGroup.reduce((sum, item) => sum + (item.estimate ?? 0), 0), collapsed: folded.includes(key) }]
  })
}

/** What dropping an item into a group writes: a move for status, a field update for the other groupings, nothing for none. */
type DropWrite =
  | { readonly _tag: 'Move'; readonly status: string }
  | { readonly _tag: 'Priority'; readonly priority: Priority }
  | { readonly _tag: 'Assignee'; readonly assignee: string | null }
  | { readonly _tag: 'Labels'; readonly tags: ReadonlyArray<string> }
  | { readonly _tag: 'Parent'; readonly parent: string | null }
  | { readonly _tag: 'Nothing' }

/** Linear: "drag and drop issues between each grouping and it will automatically adopt the properties of that grouping". */
const dropWrite = (options: { readonly group: GroupBy; readonly item: Item; readonly from: string; readonly to: string }): DropWrite => {
  const { group, item, from, to } = options
  if (from === to || group === 'none') return { _tag: 'Nothing' }
  if (group === 'status') return { _tag: 'Move', status: to }
  if (group === 'priority')
    return Option.match(decodePriority(to), {
      onNone: () => ({ _tag: 'Nothing' }),
      onSome: priority => ({ _tag: 'Priority', priority }),
    })
  if (group === 'assignee') return { _tag: 'Assignee', assignee: to === none ? null : to }
  if (group === 'parent') return to === item.id ? { _tag: 'Nothing' } : { _tag: 'Parent', parent: to === none ? null : to }
  const kept = item.tags.filter(tag => tag !== from && tag !== to)
  return { _tag: 'Labels', tags: to === none ? kept : [...kept, to] }
}

/** The caret's neighbour in what the view draws: ↑/↓ (j/k) within a group, ←/→ (h/l) to the nearest row of the next group. */
const neighbourIn = (groups: ReadonlyArray<Group>, id: string, direction: 'up' | 'down' | 'left' | 'right'): string | undefined => {
  const at = groups.flatMap((group, column) => group.items.flatMap((item, row) => (item.id === id ? [{ column, row }] : [])))[0]
  if (at === undefined) return groups.find(group => group.items.length > 0)?.items[0]?.id
  if (direction === 'up' || direction === 'down') return groups[at.column]?.items[at.row + (direction === 'up' ? -1 : 1)]?.id
  const step = direction === 'left' ? -1 : 1
  for (let column = at.column + step; column >= 0 && column < groups.length; column += step) {
    const rows = groups[column]?.items ?? []
    if (rows.length > 0) return rows[Math.min(at.row, rows.length - 1)]?.id
  }
  return undefined
}

/** In a list, ↑/↓ cross group boundaries: the rows read top to bottom as one list. */
const neighbourInList = (groups: ReadonlyArray<Group>, id: string, direction: 'up' | 'down'): string | undefined => {
  const rows = [...new Set(groups.flatMap(group => group.items.map(item => item.id)))]
  const index = rows.indexOf(id)
  if (index === -1) return rows[0]
  return rows[index + (direction === 'up' ? -1 : 1)]
}

/** The projects the board's items are in, each once, by path: what the project filter offers. */
const projectsOf = (items: ReadonlyArray<Item>): ReadonlyArray<string> =>
  [...new Set(items.flatMap(item => (item.project === null ? [] : [item.project])))].toSorted((left, right) => left.localeCompare(right))

/** A parent's progress: its children that reached a done column, of all its children. */
const subProgress = (columns: ReadonlyArray<Column>, items: ReadonlyArray<Item>, id: string) => {
  const children = items.filter(item => item.parent === id)
  const done = new Set(columns.filter(column => column.category === 'done').map(column => column.id))
  return { done: children.filter(child => done.has(child.status)).length, total: children.length }
}

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/**
 * dshfiles' feed: the channel it replaced, oldest first so the newest item sits beside the composer, under one heading
 * per day (Today, Yesterday, then `Monday, Dec 1`). A touched item moves down to today.
 */
const feedSections = (items: ReadonlyArray<Item>, now: number) => {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const day = 24 * 60 * 60 * 1000
  const titleOf = (at: number) => {
    const start = new Date(at)
    start.setHours(0, 0, 0, 0)
    if (start.getTime() === today.getTime()) return 'Today'
    if (start.getTime() === today.getTime() - day) return 'Yesterday'
    return `${weekdays[start.getDay()]}, ${months[start.getMonth()]} ${start.getDate()}`
  }
  const sections: Array<{ title: string; items: Array<Item> }> = []
  for (const item of items.toSorted((left, right) => left.updatedAt - right.updatedAt)) {
    const title = titleOf(item.updatedAt)
    const last = sections.at(-1)
    if (last?.title === title) last.items.push(item)
    else sections.push({ title, items: [item] })
  }
  return sections
}

/** Where a drop between cards puts the dropped items in the manual order: after the card above, or first. */
const anchorBefore = (group: Group, index: number, moving: ReadonlyArray<string>): string | null => {
  const above = group.items.slice(0, index).filter(item => !moving.includes(item.id))
  return above.at(-1)?.id ?? null
}

/** The board's view model, one namespace: the URL codec, the groups a view draws, drops, the caret, sub-item progress and the feed. */
export class BoardViews {
  static readonly defaultView = defaultView
  static readonly paramNames = viewParamNames
  static readonly layouts = Layout.literals
  static readonly groupings = GroupBy.literals
  static readonly orderings = OrderBy.literals
  static readonly properties = DisplayProperty.literals
  static readonly priorities = priorityOrder
  /** Linear's priority menu keys: 0 none, 1 urgent … 4 low. */
  static readonly priorityKeys = priorityKeys
  static readonly noProject = noProject
  static readonly projects = projectsOf
  static readonly fromParams = viewFromParams
  static readonly toParams = viewToParams
  static readonly groups = viewGroups
  static readonly dropWrite = dropWrite
  static readonly neighbourIn = neighbourIn
  static readonly neighbourInList = neighbourInList
  static readonly subProgress = subProgress
  static readonly feed = feedSections
  static readonly anchorBefore = anchorBefore
}
