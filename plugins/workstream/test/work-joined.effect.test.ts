import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { IslandEvents } from '@notrecode/web-plugin'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import type { BoardRow, BoardView } from '../src/contracts.ts'
import { WorkstreamHeadline } from '../src/headline.ts'
import { WorkSources, type SourceRow, type WorkRows, type WorkSource } from '../src/sources.ts'
import {
  CopyValue,
  LoadBoard,
  LoadCommits,
  LoadHistory,
  LoadRows,
  LoadSources,
  MoveItem,
  MoveRow,
  ReadOpening,
  WorkMessage,
  WorkNoDeps,
  workUrl,
} from '../src/ui/work.ts'

/** The joined list: the board's rows and other plugins', by state, each source on its own (plans/work/one-work-model.md). */

const now = Date.UTC(2026, 11, 27, 12, 0, 0)
const minute = 60_000

const own = (over: Pick<BoardRow, 'id' | 'text' | 'stage'> & Partial<BoardRow>): BoardRow => ({
  key: `/dev/shop:${over.id}`,
  mark: 'idle',
  stageText: over.stage,
  project: '/dev/shop',
  kind: 'item',
  state: 'open',
  workstream: null,
  plan: null,
  threads: [],
  commits: [],
  writtenAt: now - 60 * minute,
  attention: null,
  questions: [],
  waitingQuestions: [],
  next: null,
  command: null,
  stalled: null,
  queue: null,
  path: 'plans/work/shop.md',
  line: 3,
  ...WorkstreamHeadline.of(over.text),
  ...over,
})

const board: BoardView = {
  projects: [{ root: '/dev/shop', name: 'Shop', repository: null, error: null, commits: 'current' }],
  threads: [{ id: 't-1', title: 'Leo', nodes: ['/dev/shop:tm000001'] }],
  rows: [
    own({ id: 'tm000001', text: 'Move the retry settings', stage: 'in-progress', writtenAt: now - 22 * minute, threads: [{ id: 't-1', title: 'Leo' }] }),
    own({ id: 'ak000001', kind: 'ask', text: 'Try a refused card again?', stage: 'queued', attention: { action: 'decide' } }),
    own({ id: 'tm000002', text: 'Old export', stage: 'landed', state: 'done' }),
  ],
  groups: [],
  changelog: [],
  counts: { queued: 1, inProgress: 1, built: 0, landed: 1, closed: 0, needsYou: 1 },
  since: 0,
}

const backlog: WorkSource = { id: 'backlog', title: 'Backlog', icon: 'kanban', watch: 'backlog.watch' }
const tasks: WorkSource = { id: 'task-collab', title: 'Shared tasks', icon: 'users', watch: 'tasks.watch' }

const card = (over: Partial<SourceRow> & Pick<SourceRow, 'id' | 'title'>): WorkRows['rows'][number] => ({
  ref: `b:${over.id}`,
  state: 'active',
  word: 'Doing',
  attention: null,
  owner: null,
  at: now - 4 * minute,
  open: { kind: 'backlog.board', params: { item: over.id } },
  ...over,
  source: 'backlog',
  lines: [],
})

const cards: WorkRows = {
  sources: [{ id: 'backlog', title: 'Backlog', state: 'complete', reason: '' }],
  rows: [
    card({ id: 'k3f9', title: 'Refunds fail twice', owner: 'Mona' }),
    card({ id: 'p2x1', title: 'Email on refund', state: 'review', word: 'Review', attention: 'Needs your review' }),
  ],
  unplaced: [],
}

const lines: WorkRows = {
  sources: [{ id: 'task-collab', title: 'Shared tasks', state: 'complete', reason: '' }],
  rows: [],
  unplaced: [{ of: { source: 'backlog', id: 'k3f9' }, text: 'Shared task · 2 of 3 agents', over: false, by: 'task-collab' }],
}

const scene = (sources: ReadonlyArray<WorkSource>, url: Partial<typeof workUrl.defaults> = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(WorkNoDeps, {})
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        while (s.pending.some(entry => entry.command.name === 'work-island/LoadHistory'))
          s.resolve(LoadHistory, WorkMessage.HistoryLoaded({ key: '', entries: [] }))
      }),
    )

    return s
      .resolve(workUrl.reading, { ...workUrl.defaults, ...url })
      .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
      .resolve(LoadSources, WorkMessage.SourcesLoaded({ sources }))
  })

const loaded = WorkMessage.Loaded({ board, now })
const joined = (url: Partial<typeof workUrl.defaults> = {}) =>
  Effect.map(scene([backlog, tasks], url), s =>
    s
      .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'backlog', read: cards, now }))
      .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'task-collab', read: lines, now }))
      .resolve(LoadBoard, loaded),
  )

const row = (key: string) => Locator.attr('data-work-joined-row', key)
const refunds = row('backlog:k3f9')
const settings = row('/dev/shop:tm000001')

describe('the joined Workstreams list', () => {
  it.effect('puts every source’s rows in one list by state, newest first, a shared task as a line under its item', () =>
    Effect.gen(function* () {
      const s = yield* joined()
      s.expect(Locator.attr('data-work-state'))
        .toHaveCount(4)
        .expect(Locator.attr('data-work-joined-row'))
        .toHaveCount(4)
        .expect(refunds)
        .toHaveText(/Refunds fail twice/)
        .expect(refunds)
        .toHaveText(/Backlog · Doing/)
        .expect(refunds)
        .toHaveText(/Shared task · 2 of 3 agents/)
        .expect(refunds)
        .toHaveText(/4m/)
        .expect(settings)
        .toHaveText(/Work file · In progress/)
        .expect(row('/dev/shop:ak000001'))
        .toHaveText(/Ask · Waiting for an answer/)
        // No id in a row: it is in the menu and found by the filter.
        .expect(Locator.inside(refunds, Locator.text('k3f9')))
        .toBeAbsent()
        // Done waits folded behind its count.
        .expect(row('/dev/shop:tm000002'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-notes'))
        .toBeAbsent()
        // The person's two: the ask and the item in review.
        .expect(Locator.attr('data-work-needs-count', '2'))
        .toExist()
      s.click(Locator.attr('data-work-fold', 'done')).expect(row('/dev/shop:tm000002')).toExist()
    }),
  )

  // The board's commits are behind: one note names the project, one second read runs, and the answer says what is still behind.
  const behindShop: BoardView = { ...board, projects: board.projects.map(project => ({ ...project, commits: 'behind' as const })) }
  const note = (key: string) => Locator.attr('data-work-note', key)

  it.effect('a project whose commits are behind is named once, read once more, and kept as last known when still behind', () =>
    Effect.gen(function* () {
      const s = yield* scene([backlog, tasks])
      s.resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'backlog', read: cards, now }))
        .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'task-collab', read: lines, now }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: behindShop, now }))
        .expectHas(LoadCommits.make({ window: workUrl.defaults.window, moves: 0 }))
        .expect(note('reading-commits:Shop'))
        .toHaveText('Reading new commits of Shop…')
        .resolve(LoadCommits, WorkMessage.Loaded({ board: behindShop, now, settled: true, moves: 0 }))
        .expect(note('reading-commits:Shop'))
        .toBeAbsent()
        .expect(note('last-known-Shop'))
        .toHaveText(/Could not refresh “Shop”\. Showing its last known stages\./)
        .expect(Locator.attr('data-work-note-action', 'Retry'))
        .toHaveText('Try again')
        .fire(Locator.attr('data-work-note-action', 'Retry'), 'click')
        .resolve(LoadSources, WorkMessage.SourcesLoaded({ sources: [backlog, tasks] }))
        .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'backlog', read: cards, now }))
        .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'task-collab', read: lines, now }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
        .expect(note('last-known-Shop'))
        .toBeAbsent()
      assert.strictEqual(s.pending.filter(entry => entry.command.name === 'work-island/LoadCommits').length, 0, 'one second read only')
    }),
  )

  // A second read begun before a local move is not used; the move's own read is the one that counts.
  it.effect('an answer of a read begun before a local move is not used, and the note stays', () =>
    Effect.gen(function* () {
      const kanban: WorkSource = { ...backlog, reorder: 'backlog.reorder' }
      const queued = (id: string, text: string, at: number) =>
        own({ id, text, stage: 'queued', path: 'plans/work/queue.md', line: at, writtenAt: now - (60 - at) * minute })
      const rows = { ...behindShop, rows: [...board.rows, queued('qa000001', 'First', 5), queued('qa000002', 'Second', 6)] }
      const dragOf = (key: string) => Locator.attr('data-work-drag', key)
      const over = { x: 10, y: 4, width: 400, height: 48 }
      const drop = (key: string) => ({ data: { 'application/x-notrecode-work-item': key }, y: 4, height: 48 })
      const s = yield* scene([kanban, tasks])
      s.resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'backlog', read: cards, now }))
        .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'task-collab', read: lines, now }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: rows, now }))
        .expectHas(LoadCommits.make({ window: workUrl.defaults.window, moves: 0 }))
        .fire(dragOf('/dev/shop:qa000002'), 'dragstart')
        .fire(dragOf('/dev/shop:qa000001'), 'dragover', over)
        .drop(dragOf('/dev/shop:qa000001'), drop('/dev/shop:qa000002'))
        .resolve(MoveItem, WorkMessage.Moved())
        .expectHas(LoadBoard.make({ window: workUrl.defaults.window }))
        // The answer of the read begun before the move arrives after it: it is not used, so the note keeps reading.
        .resolve(LoadCommits, WorkMessage.Loaded({ board: behindShop, now, settled: true, moves: 0 }))
        .expect(note('reading-commits:Shop'))
        .toExist()
        .expect(note('last-known-Shop'))
        .toBeAbsent()
        // The move's own read is the one that counts: its second read answers still behind, as the last known stages.
        .resolve(LoadBoard, WorkMessage.Loaded({ board: rows, now }))
        .resolve(LoadCommits, WorkMessage.Loaded({ board: behindShop, now, settled: true, moves: 1 }))
        .expect(note('reading-commits:Shop'))
        .toBeAbsent()
        .expect(note('last-known-Shop'))
        .toExist()
    }),
  )

  // While a drop is not yet saved, a settled answer of a commits read is not drawn: it would put the unsaved order back.
  it.effect('a settled commits answer during an unsaved drop is ignored until the move is answered', () =>
    Effect.gen(function* () {
      const kanban: WorkSource = { ...backlog, reorder: 'backlog.reorder' }
      const queued = (id: string, text: string, at: number) =>
        own({ id, text, stage: 'queued', path: 'plans/work/queue.md', line: at, writtenAt: now - (60 - at) * minute })
      const rows = { ...behindShop, rows: [...board.rows, queued('qa000001', 'First', 5), queued('qa000002', 'Second', 6)] }
      const dragOf = (key: string) => Locator.attr('data-work-drag', key)
      const over = { x: 10, y: 4, width: 400, height: 48 }
      const drop = (key: string) => ({ data: { 'application/x-notrecode-work-item': key }, y: 4, height: 48 })
      const toDo = Locator.attr('data-work-state', 'to-do')
      const s = yield* scene([kanban, tasks])
      s.resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'backlog', read: cards, now }))
        .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'task-collab', read: lines, now }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: rows, now }))
        .expectHas(LoadCommits.make({ window: workUrl.defaults.window, moves: 0 }))
        .fire(dragOf('/dev/shop:qa000002'), 'dragstart')
        .fire(dragOf('/dev/shop:qa000001'), 'dragover', over)
        .drop(dragOf('/dev/shop:qa000001'), drop('/dev/shop:qa000002'))
        .expectHas(MoveItem.make({ root: '/dev/shop', id: 'qa000002', target: 'qa000001', edge: 'before' }))
        .expect(toDo)
        .toHaveText(/Second.*First/su)
        // The move is not answered yet: the settled answer carries the stages without the unsaved order and must not replace them.
        .resolve(LoadCommits, WorkMessage.Loaded({ board: behindShop, now, settled: true, moves: 0 }))
        .expect(toDo)
        .toHaveText(/Second.*First/su)
        .resolve(MoveItem, WorkMessage.Moved())
        .expectHas(LoadBoard.make({ window: workUrl.defaults.window }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: rows, now }))
        .resolve(LoadCommits, WorkMessage.Loaded({ board: behindShop, now, settled: true, moves: 1 }))
    }),
  )

  it.effect('with no other plugin’s source it stays the list by stage', () =>
    Effect.gen(function* () {
      const s = yield* scene([])
      s.resolve(LoadBoard, loaded).expect(Locator.attr('data-work-joined')).toBeAbsent().expect(Locator.attr('data-work-group', 'in-progress')).toExist()
    }),
  )

  it.effect('draws what has come: a slow board or a source that failed never holds the others back, and each says so', () =>
    Effect.gen(function* () {
      const s = yield* scene([backlog, tasks])
      s.resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'backlog', read: cards, now }))
        .expect(refunds)
        .toExist()
        .expect(Locator.attr('data-work-note', 'reading'))
        .toHaveText('Reading work files, Shared tasks…')
        .resolve(
          LoadRows,
          WorkMessage.RowsLoaded({ source: 'task-collab', read: WorkSources.failedSource(tasks, 'Could not read Shared tasks. Try again.'), now }),
        )
        .resolve(LoadBoard, WorkMessage.Failed({ message: 'The repository did not answer.' }))
        .expect(refunds)
        .toExist()
        .expect(Locator.attr('data-work-note', 'reading'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-note', 'failed-task-collab'))
        .toHaveText(/Could not read Shared tasks\./)
        .expect(Locator.attr('data-work-note', 'failed-board'))
        .toHaveText(/The repository did not answer\./)
    }),
  )

  it.effect('keeps a source’s rows when it fails later, and drops them once its plugin is off', () =>
    Effect.gen(function* () {
      const s = yield* joined()
      s.subscription(Subscription.keyOf('work-source-backlog', ['backlog', 'backlog.watch']), WorkMessage.SourceMoved({ id: 'backlog' }))
        .resolve(
          LoadRows,
          WorkMessage.RowsLoaded({ source: 'backlog', read: WorkSources.failedSource(backlog, 'Could not read Backlog. Try again.'), now: now + 5 * minute }),
        )
        .expect(refunds)
        .toExist()
        .expect(Locator.attr('data-work-note', 'failed-backlog'))
        .toHaveText(/Its rows are from 5m ago\./)
      s.subscription('work-sources', WorkMessage.SourcesMoved())
        .resolve(LoadSources, WorkMessage.SourcesLoaded({ sources: [tasks] }))
        .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'task-collab', read: lines, now }))
        .expect(refunds)
        .toBeAbsent()
        .expect(settings)
        .toExist()
        .expect(Locator.attr('data-work-note', 'unplaced-task-collab'))
        .toHaveText('Shared tasks speaks of 1 row this list does not hold.')
    }),
  )

  it.effect('filters by state, source, Needs you and id, and a stage in an old address stands for its state', () =>
    Effect.gen(function* () {
      const s = yield* joined()
      s.childEmit(SelectField, 'source', SelectFieldEvents.Changed({ value: 'backlog' }))
        .resolve(workUrl.writing, undefined)
        .expect(settings)
        .toBeAbsent()
        .expect(refunds)
        .toExist()
      const review = yield* joined({ state: 'review' })
      review.expect(Locator.attr('data-work-joined-row')).toHaveCount(1).expect(row('backlog:p2x1')).toExist()
      const needs = yield* joined({ needs: 'yes' })
      needs.expect(Locator.attr('data-work-joined-row')).toHaveCount(2)
      const byId = yield* joined({ q: 'b:k3f9' })
      byId.expect(Locator.attr('data-work-joined-row')).toHaveCount(1).expect(refunds).toExist()
      const old = yield* joined({ stage: 'landed' })
      old.expect(Locator.attr('data-work-joined-row')).toHaveCount(1).expect(row('/dev/shop:tm000002')).toExist()
      const nothing = yield* joined({ q: 'zebra', state: 'dropped' })
      nothing.expect(Locator.attr('data-work-filtered')).toHaveText(/No work matches “zebra” and the state Dropped/)
    }),
  )

  it.effect('a project filter hides the rows that name no project, and says how many', () =>
    Effect.gen(function* () {
      const s = yield* joined({ project: '/dev/shop' })
      s.expect(refunds)
        .toBeAbsent()
        .expect(settings)
        .toExist()
        .expect(Locator.attr('data-work-note', 'hidden-backlog'))
        .toHaveText(/2 rows of Backlog hidden: they name no project\./)
        .click(Locator.attr('data-work-note-action', 'EveryProject'))
        .emitted(IslandEvents.PanelMoved({ params: { project: '' } }))
        .resolve(workUrl.writing, undefined)
        .expect(refunds)
        .toExist()
    }),
  )

  it.effect('opens its own row in the sheet and another plugin’s in that plugin’s panel, and copies an id from the menu', () =>
    Effect.gen(function* () {
      const s = yield* joined()
      s.click(refunds).emitted(IslandEvents.OpenPanel({ kind: 'backlog.board', params: { item: 'k3f9' } }))
      s.expect(Locator.attr('data-work-detail')).toBeAbsent()
      s.click(Locator.attr('data-work-row-more', 'backlog:k3f9'))
        .childEmit(Menu, 'menu:work-row-more-backlog-k3f9', MenuEvents.Picked({ value: 'copy-id' }))
        .expectHas(CopyValue.make({ text: 'b:k3f9', what: 'id' }))
        .resolve(CopyValue, WorkMessage.Copied({ what: 'id', ok: true }))
      s.click(settings).resolve(workUrl.writing, undefined).expect(settings).toHaveAttribute('aria-current', 'true')
    }),
  )

  it.effect('a queued row drags among the rows of its own plan, another plugin’s among its own order, and none across', () =>
    Effect.gen(function* () {
      const queuedBoard: BoardView = {
        ...board,
        rows: [
          ...board.rows,
          own({ id: 'qa000001', text: 'First', stage: 'queued', path: 'plans/work/queue.md', line: 5, writtenAt: now - 50 * minute }),
          own({ id: 'qa000002', text: 'Second', stage: 'queued', path: 'plans/work/queue.md', line: 6, writtenAt: now - 40 * minute }),
        ],
      }
      const kanban: WorkSource = { ...backlog, reorder: 'backlog.reorder' }
      const waiting = (id: string, at: number) =>
        card({ id, title: `Item ${id}`, state: 'to-do', word: 'Todo', at: now - at * minute, place: { in: 'backlog:todo', at } })
      const s = yield* scene([kanban, tasks])
      s.resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'backlog', read: { ...cards, rows: [...cards.rows, waiting('b1', 1), waiting('b2', 2)] }, now }))
        .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'task-collab', read: lines, now }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: queuedBoard, now }))
      const dragOf = (key: string) => Locator.attr('data-work-drag', key)
      const over = { x: 10, y: 4, width: 400, height: 48 }
      const drop = (key: string) => ({ data: { 'application/x-notrecode-work-item': key }, y: 4, height: 48 })
      const [one, two] = ['/dev/shop:qa000001', '/dev/shop:qa000002'] as const
      // Its plan's order, though the second was written last.
      const toDo = Locator.attr('data-work-state', 'to-do')
      s.expect(toDo).toHaveText(/First.*Second/su)
      // What is under way has no order to change.
      s.expect(dragOf('/dev/shop:tm000001')).toBeAbsent().expect(dragOf('backlog:k3f9')).toBeAbsent()

      s.fire(dragOf(two), 'dragstart')
        .fire(dragOf('backlog:b1'), 'dragover', over)
        .expect(dragOf('backlog:b1'))
        .toHaveAttribute('data-drop-edge', false)
        .fire(dragOf(one), 'dragover', over)
        .expect(dragOf(one))
        .toHaveAttribute('data-drop-edge', 'before')
        .drop(dragOf(one), drop(two))
        .expectExact(MoveItem.make({ root: '/dev/shop', id: 'qa000002', target: 'qa000001', edge: 'before' }))
        .expect(toDo)
        .toHaveText(/Second.*First/su)
        .resolve(MoveItem, WorkMessage.MoveFailed({ message: 'The file could not be written.' }))
        // A failed move reads the board again, so the order on screen is the one jj holds, not the unsaved one.
        .resolve(LoadBoard, WorkMessage.Loaded({ board: queuedBoard, now }))
        .expect(toDo)
        .toHaveText(/First.*Second/su)

      s.drop(dragOf('backlog:b1'), drop('backlog:b2'))
        .expectExact(MoveRow.make({ source: 'backlog', operation: 'backlog.reorder', id: 'b2', after: null }))
        .expect(toDo)
        .toHaveText(/Item b2.*Item b1/su)
        .resolve(MoveRow, WorkMessage.RowMoved({ source: 'backlog', error: 'Not yours to change.' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText(/Not yours to change\./)
        .resolve(LoadRows, WorkMessage.RowsLoaded({ source: 'backlog', read: { ...cards, rows: [waiting('b1', 1), waiting('b2', 2)] }, now }))
        .expect(toDo)
        .toHaveText(/Item b1.*Item b2/su)
    }),
  )

  it.effect('two panels keep their own filters and folds', () =>
    Effect.gen(function* () {
      const left = yield* joined()
      const right = yield* joined()
      left.click(Locator.attr('data-work-fold', 'active'))
      left.expect(refunds).toBeAbsent()
      right.expect(refunds).toExist()
    }),
  )
})
