import { TextKit } from '@notrecode/runtime-contracts/text'
import { DragPreviews, type DropEdge } from '@notrecode/web-plugin/drag-preview'
import { Schema } from 'effect'
import type { BoardRow, BoardStage, BoardView } from '../contracts.ts'
import { ownRow, ownSources } from '../own-rows.ts'
import { WorkSources, type SourceStatus, type WorkRow, WorkRows, WorkSource, WorkState, WorkStates, workStateWords } from '../sources.ts'

/**
 * The joined list's reads, pure (plans/work/one-work-model.md): the panel reads its own rows from the board and every
 * other plugin's from `workstream.rows`, source by source, and this joins what has arrived. With no other source on, the
 * panel is the list by stage it always was and nothing here is drawn.
 */

/** One source's last answer and when it came: a later failed read keeps the rows it had and says how old they are. */
const Part = Schema.Struct({ source: Schema.String, at: Schema.Int, read: WorkRows })
type Part = typeof Part.Type

/** What the panel's model holds for the joined list. Transient, except `state` and `source`, which are in its address. */
export const joinedFields = {
  /** The other plugins' sources; the panel's own two are the board. */
  sources: Schema.Array(WorkSource),
  /** Whether the sources were asked for and answered: until then the panel cannot know which list it draws. */
  sourcesRead: Schema.Boolean,
  sourcesError: Schema.String,
  parts: Schema.Array(Part),
  /** The sources whose read is on its way. */
  reading: Schema.Array(Schema.String),
  /** The groups a person folded or opened; any other keeps its default (Done and Dropped start folded). */
  folds: Schema.Array(Schema.Struct({ state: WorkState, open: Schema.Boolean })),
  /** The groups whose every row is drawn. */
  shownAll: Schema.Array(WorkState),
}
const JoinedState = Schema.Struct(joinedFields)

export const joinedStart: typeof JoinedState.Type = {
  sources: [],
  sourcesRead: false,
  sourcesError: '',
  parts: [],
  reading: [],
  folds: [],
  shownAll: [],
}

interface JoinedModel extends Readonly<typeof JoinedState.Type> {
  readonly board: BoardView | null
  readonly error: string
  readonly state: 'all' | WorkState
  readonly source: string
  readonly stage: 'all' | BoardStage
  readonly kind: 'all' | BoardRow['kind']
  readonly q: string
  readonly needs: '' | 'yes'
  readonly project: string
  readonly thread: string
  readonly item: string
}

const own = [ownSources.item, ownSources.ask] as const
const ownIds: ReadonlyArray<string> = own.map(source => source.id)
const isOwn = (source: string) => ownIds.includes(source)

const stageStates = { queued: 'to-do', 'in-progress': 'active', built: 'review', landed: 'done', closed: 'done' } as const satisfies Record<
  BoardStage,
  WorkState
>

/** Rows a group draws before its Show N more, as the list by stage does. */
const cap = 12

interface JoinedGroup {
  readonly state: WorkState
  readonly rows: ReadonlyArray<WorkRow>
  readonly drawn: ReadonlyArray<WorkRow>
  readonly open: boolean
}

/** One quiet line under the list: what it still waits for or could not read, and the one step out. */
interface JoinedNote {
  readonly key: string
  readonly text: string
  readonly action: { readonly _tag: 'Retry' } | { readonly _tag: 'EveryProject' } | null
}

export class Joined {
  static readonly foreign = (sources: ReadonlyArray<WorkSource>) => sources.filter(source => !isOwn(source.id))

  /** Whether the panel draws the joined list: another plugin adds rows, or its address asks for a state or a source. */
  static readonly on = (model: Pick<JoinedModel, 'sources' | 'state' | 'source'>) => model.sources.length > 0 || model.state !== 'all' || model.source !== ''

  /** The state and source to keep; an address from the list by stage names a stage or a kind, which each stand for one. */
  static readonly filters = (model: Pick<JoinedModel, 'state' | 'source' | 'stage' | 'kind'>) => ({
    state: model.state !== 'all' || model.stage === 'all' ? model.state : stageStates[model.stage],
    source: model.source !== '' || model.kind === 'all' ? model.source : ownSources[model.kind].id,
  })

  /** Whether the state and source filters keep one of the board's rows. */
  static readonly keepsOwn = (model: Pick<JoinedModel, 'state' | 'source' | 'stage' | 'kind'>) => {
    const { state, source } = Joined.filters(model)
    return (row: BoardRow) => (source === '' || ownSources[row.kind].id === source) && (state === 'all' || ownRow(row).state === state)
  }

  /** The sources the filter lists: the panel's own, then the others. */
  static readonly sourcesOf = (model: Pick<JoinedModel, 'sources'>): ReadonlyArray<WorkSource> => [...own, ...model.sources]

  static readonly sourceOf = (model: Pick<JoinedModel, 'sources'>, id: string) => Joined.sourcesOf(model).find(source => source.id === id)

  /** A row's key in the panel: the board's own key, so the sheet and the address know it, else its source and its id. */
  static readonly keyOf = (row: Pick<WorkRow, 'source' | 'id'>) => (isOwn(row.source) ? row.id : `${row.source}:${row.id}`)

  static readonly isOwnRow = (row: Pick<WorkRow, 'source'>) => isOwn(row.source)

  static readonly foreignRow = (model: Pick<JoinedModel, 'parts'>, key: string) =>
    model.parts.flatMap(part => part.read.rows).find(row => Joined.keyOf(row) === key)

  /** Whether a person can drag one of the rows: its source keeps an order, and it is a row that has a place in it. */
  static readonly movable = (model: Pick<JoinedModel, 'sources'>, row: Pick<WorkRow, 'source' | 'place'>) =>
    row.place !== undefined && (isOwn(row.source) || Joined.sourceOf(model, row.source)?.reorder !== undefined)

  /**
   * Another plugin's row put next to a second one of its own group: the call its source's order operation takes, and the
   * rows as they read once it is done. Null when the two do not share an order.
   */
  static readonly moved = (
    model: Pick<JoinedModel, 'sources' | 'parts'>,
    input: { readonly key: string; readonly target: string; readonly edge: DropEdge },
  ) => {
    const from = Joined.foreignRow(model, input.key)
    const onto = Joined.foreignRow(model, input.target)
    const operation = from === undefined ? undefined : Joined.sourceOf(model, from.source)?.reorder
    if (from?.place === undefined || onto?.place === undefined || operation === undefined) return null
    if (from.id === onto.id || from.source !== onto.source || from.state !== onto.state || from.place.in !== onto.place.in) return null

    const { source, place } = from
    const rows = model.parts
      .flatMap(part => part.read.rows)
      .flatMap(row => (row.source === source && row.place?.in === place.in ? [{ id: row.id, at: row.place.at }] : []))
    const before = rows.toSorted((left, right) => left.at - right.at)
    const order = DragPreviews.placed({ order: before.map(row => row.id), dragged: from.id, target: onto.id, edge: input.edge })
    const places = new Map(order.map((id, index) => [id, { in: place.in, at: before[index]?.at ?? index }]))
    const placed = (row: WorkRow) => {
      const next = row.source === source ? places.get(row.id) : undefined
      return next === undefined ? row : { ...row, place: next }
    }
    return {
      source,
      operation,
      id: from.id,
      after: order[order.indexOf(from.id) - 1] ?? null,
      parts: model.parts.map(part => ({ ...part, read: { ...part.read, rows: part.read.rows.map(placed) } })),
    }
  }

  /** What waits on the person in the other plugins' rows: the board counts its own. */
  static readonly needsYou = (model: Pick<JoinedModel, 'parts'>) => model.parts.flatMap(part => part.read.rows).filter(row => row.attention !== null).length

  /** One source's answer taken in: a failed read keeps the rows an earlier one brought. */
  static readonly received = (parts: ReadonlyArray<Part>, input: Part): ReadonlyArray<Part> => {
    const before = parts.find(part => part.source === input.source)
    const failed = input.read.sources.some(status => status.state === 'failed')
    const kept = failed && before !== undefined ? { ...before, read: { ...before.read, sources: input.read.sources } } : input
    return [...parts.filter(part => part.source !== input.source), kept]
  }

  /**
   * The rows to draw: everything that has arrived joined first, so a line finds a row a filter hides, then the filters.
   * `keptOwn` are the board's rows the panel's own filters keep. Another plugin's rows name no project and no thread, so
   * either filter hides them, and `hidden` counts what it hid.
   */
  static readonly read = (model: JoinedModel, keptOwn: ReadonlyArray<BoardRow>) => {
    const { state, source } = Joined.filters(model)
    const keys = new Set(keptOwn.map(row => row.key))
    const everyOwn = (model.board?.rows ?? []).map(row => ({ ...ownRow(row), source: ownSources[row.kind].id, lines: [] }))
    const all = WorkSources.joinWork([{ sources: [], rows: everyOwn, unplaced: [] }, ...model.parts.map(part => part.read)])
    const query = model.q.trim().toLowerCase().replace(/^\^/u, '')
    const matches = (row: WorkRow) =>
      (state === 'all' || row.state === state) &&
      (source === '' || row.source === source) &&
      (model.needs === '' || row.attention !== null) &&
      (query === '' ||
        [row.title, row.ref, row.id, row.word, row.owner ?? '', ...row.lines.map(line => line.text)].some(text => text.toLowerCase().includes(query)))
    const others = all.rows.filter(row => !isOwn(row.source) && matches(row))
    const narrowed = model.project !== '' || model.thread !== ''

    return {
      rows: all.rows.filter(row => (isOwn(row.source) ? keys.has(row.id) : !narrowed && matches(row))),
      total: all.rows.length,
      hidden: narrowed ? others : [],
      unplaced: all.unplaced,
      statuses: all.sources,
    }
  }

  /** The rows by state, each group with what it draws: its first twelve, or every row, reaching as far as the open row. */
  static readonly groups = (model: JoinedModel, rows: ReadonlyArray<WorkRow>): ReadonlyArray<JoinedGroup> =>
    WorkState.literals.flatMap(state => {
      const inState = rows.filter(row => row.state === state)
      if (inState.length === 0) return []
      // What settled is out of the way until someone looks for it: a query or the state itself opens it.
      const looked = model.q.trim() !== '' || Joined.filters(model).state === state
      const open = model.folds.find(fold => fold.state === state)?.open ?? (!WorkStates.isSettled(state) || looked)
      const openRow = inState.findIndex(row => Joined.keyOf(row) === model.item)
      const shown = model.shownAll.includes(state) ? inState : inState.slice(0, Math.max(cap, openRow + 1))
      return [{ state, rows: inState, drawn: open ? shown : [], open }]
    })

  /** What j/k walk: the rows drawn and all of them, in drawn order. An open sheet shows a board row, so it walks only those. */
  static readonly walk = (model: JoinedModel, groups: ReadonlyArray<JoinedGroup>) => {
    const keys = (rows: ReadonlyArray<WorkRow>) => (model.item === '' ? rows : rows.filter(row => isOwn(row.source))).map(Joined.keyOf)
    return { drawn: keys(groups.flatMap(group => group.drawn)), all: keys(groups.flatMap(group => group.rows)) }
  }

  /** What the list still waits for, could not read or leaves out, one line each. */
  static readonly notes = (model: JoinedModel, read: ReturnType<typeof Joined.read>, now: number): ReadonlyArray<JoinedNote> => {
    const title = (id: string) => Joined.sourceOf(model, id)?.title ?? id
    const pending = [
      ...(model.sourcesRead ? [] : ['the other plugins']),
      ...(model.board === null && model.error === '' ? ['work files'] : []),
      ...model.reading.filter(id => !model.parts.some(part => part.source === id)).map(title),
    ]
    const troubled = (status: SourceStatus): ReadonlyArray<JoinedNote> => {
      if (status.state === 'complete') return []
      if (status.state === 'more') return [{ key: `more-${status.id}`, text: `${status.title} has more rows than this list shows.`, action: null }]
      // The rows are the last known stages: the note says so, and Try again reads them again; nothing reads them on its own.
      if (status.state === 'behind') return [{ key: `behind-${status.id}`, text: status.reason, action: { _tag: 'Retry' as const } }]
      const part = model.parts.find(each => each.source === status.id)
      const age = part === undefined || part.read.rows.length === 0 ? '' : ` Its rows are from ${TextKit.age({ now, at: part.at, style: 'detail' })}.`
      return [{ key: `failed-${status.id}`, text: `${status.reason}${age}`, action: { _tag: 'Retry' } }]
    }
    const counted = (ids: ReadonlyArray<string>) => [...Map.groupBy(ids, id => id)].map(([id, each]) => ({ id, count: each.length }))

    return [
      ...(pending.length === 0 ? [] : [{ key: 'reading', text: `Reading ${pending.join(', ')}…`, action: null }]),
      ...(model.board === null && model.error !== ''
        ? [{ key: 'failed-board', text: `Could not read the work files. ${model.error}`, action: { _tag: 'Retry' as const } }]
        : []),
      ...(model.sourcesError === ''
        ? []
        : [{ key: 'failed-sources', text: `Could not read which plugins add rows. ${model.sourcesError}`, action: { _tag: 'Retry' as const } }]),
      ...read.statuses.flatMap(troubled),
      ...counted(read.hidden.map(row => row.source)).map(({ id, count }) => ({
        key: `hidden-${id}`,
        text: `${TextKit.plural({ count, one: 'row' })} of ${title(id)} hidden: ${count === 1 ? 'it names' : 'they name'} no ${model.project === '' ? 'thread' : 'project'}.`,
        action: { _tag: 'EveryProject' as const },
      })),
      // While a source is on its way, the row a line speaks of may still come.
      ...(pending.length > 0 || model.reading.length > 0
        ? []
        : counted(read.unplaced.map(line => line.by)).map(({ id, count }) => ({
            key: `unplaced-${id}`,
            text: `${title(id)} speaks of ${TextKit.plural({ count, one: 'row' })} this list does not hold.`,
            action: null,
          }))),
    ]
  }

  /** The filters that leave nothing, in words. */
  static readonly nothing = (model: JoinedModel, threadTitle: string | undefined) => {
    const { state, source } = Joined.filters(model)
    const quoted = (text: string) => `“${TextKit.clip({ text, max: 60 })}”`
    const words = [
      ...(model.q.trim() === '' ? [] : [quoted(model.q.trim())]),
      ...(state === 'all' ? [] : [`the state ${workStateWords[state]}`]),
      ...(source === '' ? [] : [`the source ${Joined.sourceOf(model, source)?.title ?? quoted(source)}`]),
      ...(model.needs === '' ? [] : ['Needs you']),
      ...(model.thread === '' ? [] : [threadTitle === undefined ? 'this thread' : `the thread ${quoted(threadTitle)}`]),
      ...(model.project === '' ? [] : ['this project']),
    ]
    return `No work matches ${words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1) ?? ''}`}`
  }
}
