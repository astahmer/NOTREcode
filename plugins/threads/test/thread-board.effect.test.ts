// @vitest-environment happy-dom
import type { Thread } from '../src/contracts.ts'
import type { ThreadFacts } from '../src/facts-contracts.ts'
import { Component, Subscription } from '@effect/ui'
import { IslandEvents, IslandInstance } from '@notrecode/web-plugin'
import { HtmlScene } from '@effect/ui/html/testing'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { vi } from 'vitest'
import { UrlSearch } from '../src/ui/search-writer.ts'
import { LoadThreadsPage, WaitSlowMore, MarkThread, ReadClock, RowPrefetch, SearchThreads, ThreadListMessage, ThreadListNoDeps } from '../src/ui/thread-list.ts'
import { layoutUrl, ThreadLayout } from '../src/ui/list-url.ts'
import { RememberListFolds } from '../src/ui/list-folds.ts'
import { ThreadBoard } from '../src/ui/thread-board.ts'

/**
 * The thread list as a board (ask00060, b:v8fn): Display › Layout draws the list's own state groups as columns, each with
 * the list's own rows inside it, and a card carried from one column to another runs the one command that column stands
 * for. No pointer is simulated here: the columns, the cards, the address and the messages a drop sends are the evidence.
 */

const thread = (id: string, updatedAt: number, archivedAt: number | null = null): Thread => ({
  id,
  title: id,
  project: null,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt,
  archivedAt,
  forkedFrom: null,
  importedFrom: null,
})

/** A row's facts (`threads.facts`): nothing but its state and its marks differ between rows here. */
const facts = (id: string, marks: { readonly pinned?: boolean; readonly done?: boolean; readonly state?: 'idle' | 'working' | 'waiting' } = {}) => ({
  thread: id,
  unread: false,
  state: marks.state ?? ('idle' as const),
  activity: '',
  notified: 0,
  jobs: 0,
  backgroundJobs: 0,
  waitReason: '',
  subagents: 0,
  pinned: marks.pinned === true,
  done: marks.done === true,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty: false,
  host: '',
  waitingOn: '',
  inLine: false,
  wake: null,
  resumesAt: null,
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
})

/** A scene of the list's board, as `scene` answers it: what the tests below click, send and read. */
type LoadedScene = Effect.Success<ReturnType<typeof scene>>

beforeEach(() => {
  window.history.replaceState(null, '', '/')
})

/** A counts read (`threads.counts`): what the sections hold, and which subagents work (`sorted` names one of them). */
const counts = (input: {
  readonly all?: number
  readonly pinned?: number
  readonly working?: number
  readonly sections: Partial<Record<'needs-you' | 'pinned' | 'active' | 'waiting' | 'failed' | 'idle' | 'done', number>>
  readonly activeSubagents?: ReadonlyArray<{ readonly thread: string; readonly ancestors: ReadonlyArray<string> }>
  readonly runningThreads?: ReadonlyArray<{ readonly thread: string; readonly ancestors: ReadonlyArray<string> }>
}) => ({
  all: input.all ?? 0,
  archived: 0,
  needsYou: input.sections['needs-you'] ?? 0,
  pinned: input.pinned ?? 0,
  done: input.sections.done ?? 0,
  unread: 0,
  working: input.working ?? 0,
  inLine: 0,
  waiting: 0,
  elsewhere: [],
  settleAfter: 86_400_000,
  waitingAfter: 120_000,
  sections: {
    'needs-you': input.sections['needs-you'] ?? 0,
    pinned: input.sections.pinned ?? 0,
    active: input.sections.active ?? 0,
    waiting: input.sections.waiting ?? 0,
    failed: input.sections.failed ?? 0,
    idle: input.sections.idle ?? 0,
    done: input.sections.done ?? 0,
  },
  activeSubagents: input.activeSubagents ?? [],
  runningThreads: input.runningThreads ?? input.activeSubagents ?? [],
  subagents: [],
})

/**
 * One panel of the list in a scene: its address (`search`), its own panel id, its first page, the counts read and its facts
 * answered. The layout is what that panel reads from the address through its own id, as the browser's `PanelUrl.read` does.
 * `unread` leaves the facts for the test to answer, so a scene can see the list before its first read.
 */
const scene = (
  options: {
    readonly search?: string
    readonly panel?: string
    readonly live?: ReadonlyArray<string>
    readonly threads?: ReadonlyArray<Thread>
    readonly facts?: ReadonlyArray<ThreadFacts>
    readonly next?: string | null
    readonly counts?: ReturnType<typeof counts>
    readonly unread?: boolean
    readonly display?: { readonly board?: boolean }
  } = {},
) => {
  const rows = options.threads ?? [thread('a', 5_000), thread('b', 4_000)]
  const read = options.facts ?? rows.map(row => facts(row.id))
  const instance = IslandInstance.of({ id: options.panel ?? 'p1', live: id => (options.live ?? []).includes(id) })
  return Effect.gen(function* () {
    window.history.replaceState(null, '', options.search ?? '/')
    const laid = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
    laid.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: rows, next: options.next ?? null, append: false, empty: [] }))
    laid.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    laid.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    // What this panel reads of the address: its own name first, then what a panel-less link names (`PanelUrl.read`).
    const layout = yield* Effect.provideService(layoutUrl.read, IslandInstance, instance)
    laid.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: options.display ?? {} }))
    laid.subscription('layout', ThreadListMessage.LayoutOpened({ layout: layout.layout }))
    // The address's own grouping and Show states are what the panel's init reads (`ListUrl.read`), before any Command.
    if (options.counts !== undefined) laid.subscription(Subscription.keyOf('counts', ['', '', '']), ThreadListMessage.LoadedCounts({ counts: options.counts }))
    if (options.unread !== true)
      laid.subscription(
        Subscription.keyOf('facts', [
          rows
            .map(row => row.id)
            .sort()
            .join(','),
          0,
        ]),
        ThreadListMessage.LoadedFacts({ facts: read }),
      )

    return laid
  })
}

describe('the board’s one rule', () => {
  it('pins onto Pinned, unpins onto Earlier, archives onto Archived and unarchives out of it', () => {
    const move = ThreadBoard.moveFor
    assert.deepStrictEqual(move({ from: 'earlier', to: 'pinned', pinned: false, archived: false }), { _tag: 'Move', command: 'pin' })
    assert.deepStrictEqual(move({ from: 'pinned', to: 'earlier', pinned: true, archived: false }), { _tag: 'Move', command: 'unpin' })
    assert.deepStrictEqual(move({ from: 'earlier', to: 'archived', pinned: false, archived: false }), { _tag: 'Move', command: 'archive' })
    assert.deepStrictEqual(move({ from: 'archived', to: 'earlier', pinned: false, archived: true }), { _tag: 'Move', command: 'unarchive' })
  })

  it('takes no card in a column a run sets, nor on the column a card already stands in', () => {
    assert.deepStrictEqual(ThreadBoard.moveFor({ from: 'earlier', to: 'running', pinned: false, archived: false }), {
      _tag: 'Refused',
      why: 'A run sets this, not a drag',
    })
    assert.strictEqual(ThreadBoard.moveFor({ from: 'waiting', to: 'needs-you', pinned: false, archived: false })._tag, 'Refused')
    assert.strictEqual(ThreadBoard.moveFor({ from: 'pinned', to: 'pinned', pinned: true, archived: false })._tag, 'Refused')
    // Earlier is set by unpinning alone: a row that is not pinned is nothing to unpin.
    assert.strictEqual(ThreadBoard.moveFor({ from: 'running', to: 'earlier', pinned: false, archived: false })._tag, 'Refused')
  })

  it('refuses an archived card on Pinned: unarchiving alone would not land it there', () => {
    // One drop is one command, and unarchiving a card leaves a thread that is pinned in Pinned: it would not land where it
    // was dropped. No command unarchives and pins at once, so the column refuses and says what to do first.
    assert.deepStrictEqual(ThreadBoard.moveFor({ from: 'archived', to: 'pinned', pinned: false, archived: true }), {
      _tag: 'Refused',
      why: 'Unarchive it first',
    })
  })

  it('names each command in the word a column says while a card is carried', () => {
    // The word is the command's, never where the card is guessed to land: a pinned thread that runs goes back to Running
    // from Earlier, and the column still says Unpin. The column's own line is `thread-board.system.test.ts`'s drag.
    assert.deepStrictEqual(
      [ThreadBoard.doing('pin'), ThreadBoard.doing('unpin'), ThreadBoard.doing('archive'), ThreadBoard.doing('unarchive')],
      ['Pin', 'Unpin', 'Archive', 'Unarchive'],
    )
  })

  it('draws Archived as a column only where the list shows archived threads', () => {
    assert.deepStrictEqual(ThreadBoard.columnsOf({ archived: false }), ['needs-you', 'pinned', 'running', 'waiting', 'earlier'])
    assert.deepStrictEqual(ThreadBoard.columnsOf({ archived: true }), ['needs-you', 'pinned', 'running', 'waiting', 'earlier', 'archived'])
  })
})

describe('the thread list as a board', () => {
  it.effect('draws the state groups as columns, with the list’s own rows as cards', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.p1.layout=board' })
      s.expect(Locator.attr('data-board', '')).toExist()
      for (const key of ['needs-you', 'pinned', 'running', 'waiting', 'earlier']) s.expect(Locator.attr('data-column', key)).toExist()
      s.expect(Locator.attr('data-column', 'archived')).toBeAbsent()
      // Every column draws, a column being where a card lands; the two idle rows stand in Earlier.
      s.expect(Locator.inside(Locator.attr('data-column', 'earlier'), Locator.attr('data-thread', 'a'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-column', 'earlier'), Locator.attr('data-thread', 'b'))).toExist()
      // A card is the row itself: its menu, its keys, its click and its drag are the row's own.
      s.expect(Locator.inside(Locator.attr('data-column', 'earlier'), Locator.attr('data-board-card', ''))).toHaveCount(2)
      // A column a run sets says so before anything is carried: Needs you, Running and Waiting take no card.
      s.expect(Locator.attr('data-computed', 'true')).toHaveCount(3)
      s.expect(Locator.attr('data-column', 'running')).toHaveText(/Running/)
    }),
  )

  it.effect('draws no board while a search replaces the rows with its hits', () =>
    Effect.gen(function* () {
      // The search's address write is a real debounce timer (search-writer.ts): a fake clock lets the test run past it.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()))
      const s = yield* scene({ search: '/?p.threads.p1.layout=board' })
      s.type(Locator.attr('data-page-search', ''), 'nothing at all')
      // The query is the list's at once (the board is off before the search answers); the debounced search follows it.
      s.expect(Locator.attr('data-board', '')).toBeAbsent()
      // The search ends the way a person ends it: clearing cancels the debounced write still pending and empties the address.
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [], notSearched: [] }))
      s.keydown(Locator.attr('data-page-search', ''), 'Escape')
      vi.advanceTimersByTime(UrlSearch.searchDelayMillis)
      assert.notInclude(globalThis.location.search, 'nothing', 'the debounced search wrote its query into the page address after the search test')
    }),
  )

  it.effect('keeps its own view per panel: two panels of the kind on one page, one a board and one a list', () =>
    Effect.gen(function* () {
      const board = yield* scene({ search: '/?p.threads.p1.layout=board', panel: 'p1', live: ['p1', 'p2'] })
      const list = yield* scene({ search: '/?p.threads.p1.layout=board', panel: 'p2', live: ['p1', 'p2'] })
      board.expect(Locator.attr('data-layout', 'board')).toExist().expect(Locator.attr('data-board', '')).toExist()
      list.expect(Locator.attr('data-layout', 'list')).toExist().expect(Locator.attr('data-board', '')).toBeAbsent()
    }),
  )

  it.effect('writes the view under the panel that picked it, so the other panel keeps its own', () =>
    Effect.gen(function* () {
      const second = { id: 'p2', live: (id: string) => id === 'p1' || id === 'p2' }
      yield* layoutUrl.write({ layout: 'board' }).pipe(Effect.provideService(IslandInstance, IslandInstance.of(second)))
      assert.strictEqual(new URLSearchParams(globalThis.location.search).get('p.threads.p2.layout'), 'board')
      yield* layoutUrl
        .write({ layout: 'list' })
        .pipe(Effect.provideService(IslandInstance, IslandInstance.of({ id: 'p3', live: id => id === 'p1' || id === 'p2' || id === 'p3' })))
      const after = new URLSearchParams(globalThis.location.search)
      assert.strictEqual(after.get('p.threads.p2.layout'), 'board', 'the first panel keeps the view it picked')
      assert.isNull(after.get('p.threads.p3.layout'), 'a default writes nothing: the list is the default')
    }),
  )

  // The head had a one-press switch of its own beside Display for a day (2026-12-27); Layout in Display is the one way now.
  it.effect('switches to the board from Display’s Layout alone, and back to the person’s own grouping', () =>
    Effect.gen(function* () {
      // Grouped by project: a grouping the board never draws, so its return is what the second pick shows.
      const s = yield* scene({ search: '/?p.threads.group=project' })
      const pick = (value: string) => {
        s.childEmit(Menu, 'view-menu-layout', MenuEvents.Picked({ value }))
        // The pick writes the panel's address key; the scene acknowledges it.
        s.resolve(layoutUrl.writing, undefined)
      }
      const head = Locator.attr('id', 'thread-list-toolbar')
      const groupRow = Locator.inside(Locator.attr('id', 'thread-display-menu'), Locator.attr('data-list-option', 'view:group'))
      s.expect(Locator.inside(head, Locator.attr('aria-label', 'Show as board'))).toBeAbsent()
      pick('layout:board')
      s.expect(Locator.attr('data-layout', 'board')).toExist()
      s.expect(Locator.attr('data-board', '')).toExist()
      s.expect(Locator.inside(head, Locator.attr('aria-label', 'Show as list'))).toBeAbsent()
      s.expect(groupRow).toHaveText(/Project/)
      pick('layout:list')
      s.expect(Locator.attr('data-layout', 'list')).toExist()
      s.expect(Locator.attr('data-board', '')).toBeAbsent()
      s.expect(groupRow).toHaveText(/Project/)
    }),
  )
  it.effect(
    'an installation that turns the board off (`threads.listDisplay.board: false`) draws no switch, no Layout row, and opens a board link as the list',
    () =>
      Effect.gen(function* () {
        const s = yield* scene({ search: '/?p.threads.p1.layout=board', display: { board: false } })
        s.expect(Locator.attr('data-layout', 'list')).toExist()
        s.expect(Locator.attr('data-board', '')).toBeAbsent()
        s.expect(Locator.attr('id', 'thread-layout-toggle')).toBeAbsent()
        s.expect(Locator.inside(Locator.attr('id', 'thread-display-menu'), Locator.attr('data-list-option', 'view:layout'))).toBeAbsent()
        s.expect(Locator.inside(Locator.attr('id', 'thread-display-menu'), Locator.attr('data-list-option', 'view:group'))).toExist()
      }),
  )
})
const dragType = 'application/x-notrecode-thread'

describe('a drop sends the message the card’s menu sends', () => {
  it.effect('pins a card dropped on Pinned', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.p1.layout=board' })
      s.drop(Locator.attr('data-column', 'pinned'), { data: { [dragType]: 'a' } })
      s.expectExact(MarkThread.make({ threadId: 'a', mark: 'pin' }))
      s.resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a', mark: 'pin' }))
    }),
  )

  it.effect('unpins a pinned card dropped on Earlier: Earlier is set by unpinning', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.p1.layout=board', facts: [facts('a', { pinned: true }), facts('b')] })
      s.expect(Locator.inside(Locator.attr('data-column', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
      s.drop(Locator.attr('data-column', 'earlier'), { data: { [dragType]: 'a' } })
      s.expectExact(MarkThread.make({ threadId: 'a', mark: 'unpin' }))
      s.resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a', mark: 'unpin' }))
    }),
  )

  it.effect('sends nothing from a column a run sets', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.p1.layout=board' })
      s.drop(Locator.attr('data-column', 'running'), { data: { [dragType]: 'a' } })
      assert.deepStrictEqual(s.pending, [], 'Running is what a run does: a card dropped there sends no command')
    }),
  )
})

/** The state columns the board draws, in the list's order (`thread-board.ts`). */
const boardColumns = ['needs-you', 'pinned', 'running', 'waiting', 'earlier'] as const

/**
 * The panel hears its own layout: what a link, Back or another panel's pick delivers, and the same message a Display pick
 * sends (`ChoseLayout`). The menu itself is a child component a scene does not drive, so the press is the system test's.
 */
const heardLayout = (s: LoadedScene, layout: ThreadLayout) => s.subscription('layout', ThreadListMessage.LayoutOpened({ layout }))

/**
 * BLOCKER (review 2026-12-27): the columns come from the state grouping, and `ChoseLayout` leaves Group alone, so a panel
 * whose Group was Project picked up an empty board: `listing().sections` is empty unless the grouping is state, and a
 * project grouping is what the person keeps for the list. One derived grouping, read everywhere, fixes both.
 */
describe('the board draws the state grouping, whatever Group the list keeps', () => {
  it.effect('draws its five columns when the address names another grouping', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.group=project&p.threads.p1.layout=board' })
      s.expect(Locator.attr('data-board', '')).toExist()
      for (const key of boardColumns) s.expect(Locator.attr('data-column', key)).toExist()
      // The rows are in the columns their states put them in: a project grouping never empties the board.
      s.expect(Locator.inside(Locator.attr('data-column', 'earlier'), Locator.attr('data-thread', 'a'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-column', 'earlier'), Locator.attr('data-thread', 'b'))).toExist()
    }),
  )

  it.effect('draws them when the panel hears Board, and the list keeps the grouping the person chose', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.group=project' })
      heardLayout(s, 'board')
      s.expect(Locator.attr('data-board', '')).toExist()
      s.expect(Locator.inside(Locator.attr('data-column', 'earlier'), Locator.attr('data-thread', 'a'))).toExist()
      // The person's Group stands while the board draws, and it is what the list draws again when they go back.
      s.expect(Locator.attr('data-group', 'project')).toExist()
      heardLayout(s, 'list')
      s.expect(Locator.attr('data-board', '')).toBeAbsent()
      s.expect(Locator.attr('data-group', 'project')).toExist()
    }),
  )
})

/**
 * BLOCKER (review 2026-12-27): the board drew nothing the list draws after its sections — no next page, no orphan or draft
 * groups, no skeleton before the first read — so a column could say 295 over 40 cards with no way to the rest.
 */
describe('the board reaches the pages and the groups the list reaches', () => {
  it.effect('reaches the next page from its foot, one page feeding every column', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.p1.layout=board', next: 'cursor-2' })
      s.expect(Locator.attr('data-board', '')).toExist()
      // The foot stands under the columns whatever the lane shows, so it presses rather than watches: a sentinel there would
      // read every page at once. The press is the list's own Show older, one read for the whole board.
      const older = Locator.inside(Locator.attr('id', 'thread-board-foot'), Locator.attr('id', 'threads-older'))
      s.expect(older).toExist()
      s.click(older)
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-2', append: true }), WaitSlowMore.make({ cursor: 'cursor-2' }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-2' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('c', 1_000)], next: null, append: true, empty: [] }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      // The page it read joins a column: the board reaches the rows the list reaches.
      s.expect(Locator.inside(Locator.attr('data-column', 'earlier'), Locator.attr('data-thread', 'c'))).toExist()
    }),
  )

  it.effect('says nothing of an empty column before the first read', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.p1.layout=board', unread: true })
      s.expect(Locator.attr('data-board', '')).toExist()
      // Nothing is known yet: the quiet skeleton holds the columns' place, never "Nothing here".
      s.expect(Locator.text('Nothing here')).toHaveCount(0)
      s.expect(Locator.attr('data-threads-loading')).toExist()
    }),
  )
})

/**
 * A section folded in the list has no fold on the board, which has no fold control: folding Running took the subagent rows a
 * folded parent keeps to its own line out of the board's Running column, and put them back as cards of their own.
 */
describe('a section folded in the list leaves the board as it was', () => {
  const atWork = {
    threads: [thread('lead', 5_000), thread('mid', 4_000)],
    facts: [
      { ...facts('lead'), state: 'working' as const },
      { ...facts('mid'), parent: 'lead', state: 'working' as const },
    ],
    counts: counts({
      all: 2,
      working: 2,
      sections: { active: 1 },
      activeSubagents: [{ thread: 'mid', ancestors: ['lead'] }],
      runningThreads: [
        { thread: 'lead', ancestors: [] },
        { thread: 'mid', ancestors: ['lead'] },
      ],
    }),
  }

  it.effect('draws Running as it draws it unfolded', () =>
    Effect.gen(function* () {
      /** How many cards Running draws: what the board draws, whatever the list folded. */
      const runningCards = (drawn: LoadedScene) =>
        Locator.all(drawn.root, Locator.inside(Locator.attr('data-column', 'running'), Locator.attr('data-board-card', ''))).length
      const upfolded = yield* scene({ search: '/?p.threads.p1.layout=board', ...atWork })
      const folded = yield* scene({ search: '/', ...atWork })
      // The list folds Running by its header; the board has no fold, and nothing of the list's reaches it.
      folded.click(Locator.attr('id', 'section-running')).resolve(RememberListFolds, Component.noop)
      folded.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'lead'))).toBeAbsent()
      heardLayout(folded, 'board')
      assert.strictEqual(runningCards(folded), runningCards(upfolded), 'the fold left the board as it was')
      for (const board of [upfolded, folded])
        board.expect(Locator.inside(Locator.attr('data-column', 'running'), Locator.attr('data-thread', 'lead'))).toExist()
    }),
  )
})

/**
 * The column said what a drop would do below its head, which pushed every card down the moment a drag started — the card
 * under the pointer too — and an empty column a run sets said it twice. In the head row, right of the count, nothing moves;
 * at rest an empty column says only that it is empty.
 */
describe('a carried card meets its word in the head row', () => {
  it.effect('says nothing of a drag at rest, and one word while a card is carried', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/?p.threads.p1.layout=board' })
      // At rest: an empty column a run sets is empty, and nothing says a word about a drag.
      s.expect(Locator.attr('data-part', 'drop-why')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'drop-doing')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-column', 'running'), Locator.attr('data-part', 'column-note'))).toHaveText('Nothing here')
      // A card carried: one word per column that takes it, and one reason for the rest, each in a head row.
      s.fire(Locator.attr('data-thread', 'a'), 'dragstart')
      s.expect(Locator.attr('data-part', 'drop-doing')).toHaveCount(1)
      const inHead = (column: string, part: string) =>
        Locator.inside(Locator.inside(Locator.attr('data-column', column), Locator.attr('data-part', 'column-head')), Locator.attr('data-part', part))
      s.expect(inHead('pinned', 'drop-doing')).toHaveText('Pin')
      // A column a run sets says why, once, in its own head; its quiet line stays what it is at rest.
      s.expect(inHead('running', 'drop-why')).toHaveText('A run sets this, not a drag')
      s.expect(Locator.inside(Locator.attr('data-column', 'running'), Locator.attr('data-part', 'column-note'))).toHaveText('Nothing here')
      s.fire(Locator.attr('data-thread', 'a'), 'dragend')
    }),
  )
})
