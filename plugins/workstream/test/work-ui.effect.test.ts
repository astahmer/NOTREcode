import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { slotItemChild } from '@notrecode/web-plugin/slot-items'
import { toasts } from '@notrecode/web-plugin/toast'
import { panelClasses } from '@notrecode/web-plugin/panel'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect, Option, Schema } from 'effect'
import type { BoardRow, BoardView, HistoryEntry } from '../src/contracts.ts'
import { WorkstreamHeadline } from '../src/headline.ts'
import { workCard, workPanel } from '../src/ui-metadata.ts'
import workIsland, {
  CopyLink,
  CopyValue,
  LoadBoard,
  LoadCommits,
  LoadHistory,
  LoadSources,
  MoveItem,
  ReadOpening,
  ResolveAsk,
  WatchDays,
  WorkMessage,
  WorkNoDeps,
  WorkRows,
  workUrl,
} from '../src/ui/work.ts'

/**
 * The Work panel (plugins/workstream/README.md): Linear's list grouped by stage, a desktop board over the same
 * rows, the landed changelog by week, "Needs you" as a preset, a detail pane where the person closes or declines an ask,
 * and every filter in the panel's own URL state.
 */

const now = Date.UTC(2026, 11, 7, 12, 0, 0)
const hour = 3_600_000

const row = (over: Partial<Omit<BoardRow, 'title' | 'label' | 'note'>> & Pick<BoardRow, 'id' | 'text' | 'stage'>): BoardRow => ({
  key: `${over.project ?? '/dev/notrecode'}:${over.id}`,
  mark: 'idle',
  stageText: over.stage === 'in-progress' ? 'In progress' : `${over.stage.slice(0, 1).toUpperCase()}${over.stage.slice(1)}`,
  project: '/dev/notrecode',
  kind: 'item',
  state: 'open',
  workstream: { id: 'ws000001', title: 'Files panel' },
  plan: { id: 'pn000001', title: 'Highlighting' },
  threads: [],
  commits: [],
  writtenAt: null,
  attention: null,
  questions: [],
  waitingQuestions: [],
  next: null,
  command: null,
  stalled: null,
  queue: null,
  path: 'plans/work/files.md',
  line: 3,
  ...WorkstreamHeadline.of(over.text),
  ...over,
})

const rows: ReadonlyArray<BoardRow> = [
  row({
    id: 'tm000001',
    text: 'Highlighted lines stay lit',
    stage: 'landed',
    state: 'done',
    commits: [{ id: 'aaaaaaaa1111', onTrunk: true, at: now - 30 * hour }],
  }),
  row({ id: 'tm000002', text: 'Wrap long lines', stage: 'in-progress', threads: [{ id: 't-1', title: 'Wrap lines' }] }),
  row({ id: 'tm000003', text: '**IN FLIGHT** `Minimap` — queue C; in agent-web-ux', stage: 'queued' }),
  row({
    id: 'ak000001',
    kind: 'ask',
    text: 'Reveal in Finder',
    stage: 'landed',
    state: 'landed',
    workstream: { id: 'ws000002', title: 'Asks' },
    plan: null,
    commits: [{ id: 'cccccccc', onTrunk: true, at: now - 50 * hour }],
    stalled: { kind: 'landed-not-closed', since: now - 50 * hour },
  }),
  row({
    id: 'ak000003',
    kind: 'ask',
    text: 'Waiting on the land',
    stage: 'built',
    state: 'built',
    plan: null,
    stalled: { kind: 'built-not-landed', since: now - 50 * hour },
    threads: [{ id: 't-3', title: 'Wait for the land' }],
    attention: { action: 'decide' },
    next: 'decide',
  }),
  row({
    id: 'ak000002',
    kind: 'ask',
    text: 'Diff tree or flat list',
    stage: 'built',
    state: 'built',
    project: '/dev/other',
    key: '/dev/other:ak000002',
    queue: { position: 2, status: 'queued' },
    threads: [{ id: 't-2', title: 'Diff tree' }],
  }),
]

const board: BoardView = {
  projects: [
    { root: '/dev/notrecode', name: 'NOTREcode', repository: 'acme/NOTREcode', error: null, commits: 'current' },
    { root: '/dev/other', name: 'other', repository: null, error: null, commits: 'current' },
  ],
  threads: [
    { id: 't-1', title: 'Wrap lines', nodes: ['/dev/notrecode:tm000002'] },
    { id: 't-2', title: 'Diff tree', nodes: ['/dev/other:ak000002'] },
    { id: 't-3', title: 'Wait for the land', nodes: ['/dev/notrecode:ak000003'] },
    // Linked to the plan, never to one of its items: the thread's card shows them, so the panel does too.
    { id: 't-4', title: 'Highlight files', nodes: ['/dev/notrecode:pn000001'] },
    { id: 't-5', title: 'Old spike', nodes: ['/dev/notrecode:zz000001'] },
  ],
  rows,
  groups: [],
  changelog: [
    {
      project: '/dev/notrecode',
      commit: 'aaaaaaaa1111',
      title: 'feat(editor): highlight',
      area: 'Editor',
      at: now - 30 * hour,
      lines: ['highlighted lines stay lit'],
      change: 'zxqwtlpkrmvn',
    },
    {
      project: '/dev/notrecode',
      commit: 'cccccccc1111',
      title: 'feat(files): reveal',
      area: 'Files',
      at: now - 10 * 24 * hour,
      lines: ['Reveal a file in Finder', 'Copy its path'],
    },
  ],
  counts: { queued: 1, inProgress: 1, built: 1, landed: 2, closed: 0, needsYou: 1 },
  since: now - 30 * 24 * hour,
}

/** A measured box `height` px tall. */
const rect = (height: number) => Option.some({ x: 0, y: 0, width: 220, height, top: 0, right: 220, bottom: height, left: 0 })

/** A board lane's measured box: `cards` 120 px cards tall, 6 px apart. */
const laneRect = (cards: number) => rect(cards * 126 - 6)

/**
 * The board measures each drawn lane once a read renders, then the heights of its first cards until they reach its end:
 * answer them all, as a browser would, each card `card` px tall.
 */
const measured = <S extends { resolve: (command: typeof HtmlCommand.Measure, value: ReturnType<typeof rect>) => S; readonly pending: ReadonlyArray<unknown> }>(
  s: S,
  lanes: number,
  cards = 3,
  card: (index: number) => number = () => 120,
) => {
  let next = s
  for (let lane = 0; lane < lanes; lane += 1) next = next.resolve(HtmlCommand.Measure, laneRect(cards))
  for (let index = 0; next.pending.length > 0; index += 1) next = next.resolve(HtmlCommand.Measure, rect(card(index)))
  return next
}

const FocusArgs = Schema.Struct({ ref: Schema.Struct({ key: Schema.String }) })

/** The elements the pending focus commands name, by ref key (`WorkRow-<row key>`). */
const focusing = (pending: ReadonlyArray<{ readonly command: { readonly args: unknown; readonly name: string } }>) =>
  pending
    .filter(entry => entry.command.name === 'HtmlCommand.focus')
    .flatMap(entry => Option.toArray(Schema.decodeUnknownOption(FocusArgs)(entry.command.args)).map(args => args.ref.key))

/**
 * A Workstreams scene whose sheet history reads settle empty when the test ends: most scenes look at the sheet, not at
 * its Activity, and one that does resolves its read itself first.
 */
const workScene = () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(WorkNoDeps, {})
    // No other plugin adds rows here: the list by stage. work-joined.effect.test.ts has the joined list.
    s.resolve(LoadSources, WorkMessage.SourcesLoaded({ sources: [] }))
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        while (s.pending.some(entry => entry.command.name === 'work-island/LoadSources')) s.resolve(LoadSources, WorkMessage.SourcesLoaded({ sources: [] }))
        while (s.pending.some(entry => entry.command.name === 'work-island/LoadHistory'))
          s.resolve(LoadHistory, WorkMessage.HistoryLoaded({ key: '', entries: [] }))
      }),
    )

    return s
  })

const opened = (url: Partial<typeof workUrl.defaults> = {}, opening = WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' })) =>
  Effect.gen(function* () {
    const s = yield* workScene()

    return s
      .resolve(workUrl.reading, { ...workUrl.defaults, ...url })
      .resolve(ReadOpening, opening)
      .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
  })

describe('Workstreams panel', () => {
  it.effect('is a panel kind any number of times, drawn by its own island, opened by the thread card on a thread and a row', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(workPanel.source, { _tag: 'Island', module: '@notrecode/workstream/ui/work' })
      assert.strictEqual(workPanel.multiple, true)
      assert.deepStrictEqual(workPanel.params, ['thread', 'item', 'project'])
      assert.deepStrictEqual(workPanel.narrowedBy, ['thread', 'item'])
      assert.strictEqual(workIsland.component !== undefined, true)
      assert.deepStrictEqual(workCard.query, { operation: 'workstream.board', input: { threadId: '{threadId}' } })
      assert.deepStrictEqual(workCard.rows.open.input, { kind: 'workstream.work', params: { thread: '{threadId}', item: '{key}' } })
    }),
  )

  // Views-and-projects VP21: opened while the bubbles chose a project, the layout hands it over in `params.project`, so the
  // board opens filtered on it; its own Project filter changes this panel only, and the panel keeps the pick in its params.
  it.effect('opened on the chosen project, filters on it, keeps its own pick, and an unscoped panel stays unfiltered (VP21)', () =>
    Effect.gen(function* () {
      const scoped = yield* workScene()
      scoped
        .resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '/dev/other', instance: 'p1' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
      scoped.expectHas(workUrl.save({ ...workUrl.defaults, project: '/dev/other' })).resolve(workUrl.writing, undefined)
      scoped.expect(Locator.attr('data-work-row', 'ak000002')).toExist()
      scoped.expect(Locator.attr('data-work-row', 'tm000002')).toBeAbsent()
      // A second panel opened with no project (All, or the bubbles off) shows every project: the first one's filter is its own.
      const every = yield* opened({}, WorkMessage.Opened({ thread: '', item: '', project: '', instance: 'p2' }))
      every.expect(Locator.attr('data-work-row', 'ak000002')).toExist()
      every.expect(Locator.attr('data-work-row', 'tm000002')).toExist()
      // Its own filter moves it to every project, and it writes that into its params so a reload keeps the pick.
      scoped.childEmit(SelectField, 'project', SelectFieldEvents.Changed({ value: '' })).emitted(IslandEvents.PanelMoved({ params: { project: '' } }))
      scoped.resolve(workUrl.writing, undefined)
      scoped.expect(Locator.attr('data-work-row', 'tm000002')).toExist()
      every.expect(Locator.attr('data-work-row', 'tm000002')).toExist()
    }),
  )

  // The changelog shows the note of a project whose commits are behind too: the commits it lists are the ones still being read.
  it.effect('the changelog says which project’s commits it still reads, as the joined list does', () =>
    Effect.gen(function* () {
      const behindAll: BoardView = { ...board, projects: board.projects.map(project => ({ ...project, commits: 'behind' as const })) }
      const s = yield* workScene()
      s.resolve(workUrl.reading, { ...workUrl.defaults, view: 'changelog' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: 'p3' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: behindAll, now }))
        .expectHas(LoadCommits.make({ window: workUrl.defaults.window, moves: 0 }))
        .expect(Locator.attr('data-work-note', 'reading-commits:NOTREcode'))
        .toHaveText('Reading new commits of NOTREcode…')
        .resolve(LoadCommits, WorkMessage.Loaded({ board: behindAll, now, settled: true, moves: 0 }))
        .expect(Locator.attr('data-work-note', 'last-known-NOTREcode'))
        .toHaveText(/Could not refresh “NOTREcode”\. Showing its last known stages\./)
        .expectMount(WatchDays({}))
      while (s.pending.some(entry => entry.command.name === 'work-island/LoadSources')) s.resolve(LoadSources, WorkMessage.SourcesLoaded({ sources: [] }))
    }),
  )

  // Owner, 2026-12-23: opened from the rail, the panel still held the thread a card had opened it on, and showed nothing.
  it.effect('opened from the rail, drops the thread and the item the address bar still names, and keeps the project', () =>
    Effect.gen(function* () {
      const left = { thread: 't-2', item: '/dev/other:ak000002', project: '/dev/notrecode' }
      const s = yield* opened(left, WorkMessage.Opened({ thread: '', item: '', project: '', instance: 'p1', asked: true }))
      s.expectHas(workUrl.save({ ...workUrl.defaults, project: '/dev/notrecode' })).resolve(workUrl.writing, undefined)
      s.expect(Locator.attr('data-work-thread-filter')).toBeAbsent()
      s.expect(Locator.attr('data-work-row', 'tm000003')).toExist()
      // A reload asks for nothing: the link's thread stands.
      const reloaded = yield* opened({ thread: 't-2' }, WorkMessage.Opened({ thread: '', item: '', project: '', instance: 'p1', asked: false }))
      reloaded.expect(Locator.attr('data-work-thread-filter', 't-2')).toHaveText(/Diff tree/u)
    }),
  )

  it.effect('a thread linked to a plan shows the plan\u2019s rows, and clearing its chip clears it from the panel too', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, WorkMessage.Opened({ thread: 't-4', item: '', project: '', instance: 'p1', asked: true }))
      s.resolve(workUrl.writing, undefined)
      s.expect(Locator.attr('data-work-row', 'tm000001')).toExist()
      s.expect(Locator.attr('data-work-row', 'ak000003')).toBeAbsent()
      s.click(Locator.attr('data-work-thread-filter', 't-4')).emitted(IslandEvents.PanelMoved({ params: { thread: '' } }))
      s.resolve(workUrl.writing, undefined)
      s.expect(Locator.attr('data-work-row', 'ak000003')).toExist()
    }),
  )

  it.effect('filters that leave nothing name the one that did it and offer the whole project', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '/dev/notrecode', thread: 't-5', kind: 'item' })
      s.expect(Locator.attr('data-work-filtered')).toHaveText(/No work matches the thread “Old spike”/u)
      s.expect(Locator.attr('data-work-filtered')).toHaveText(/Show all work in NOTREcode/u)
      s.click(Locator.inside(Locator.attr('data-work-filtered'), Locator.tag('button')))
        .emitted(IslandEvents.PanelMoved({ params: { thread: '' } }))
        .resolve(workUrl.writing, undefined)
      s.expect(Locator.attr('data-work-row', 'tm000003')).toExist()
      s.expect(Locator.attr('data-work-row', 'ak000002')).toBeAbsent()
      // Each filter alone keeps rows here; only the two together leave none, so both are named.
      const both = yield* opened({ stage: 'queued', needs: 'yes' })
      both.expect(Locator.attr('data-work-filtered')).toHaveText(/No work matches the stage Queued and Needs you/u)
    }),
  )

  // Owner, 2026-12-18: a message's ask chip opens the panel by the ask's id alone; the board names the project it lives in.
  it.effect('opened on a bare ask id, settles on that row once the board names its project', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, WorkMessage.Opened({ thread: '', item: 'ak000002', project: '', instance: '' }))
      s.expectHas(workUrl.save({ ...workUrl.defaults, item: '/dev/other:ak000002' }))
        .resolve(workUrl.writing, undefined)
        .resolve(workUrl.writing, undefined)
      s.expect(Locator.attr('data-work-detail', 'ak000002')).toExist()
    }),
  )

  it.effect('the filters keep a stage, a project, a kind, the rows that need the person, a thread and the query', () =>
    Effect.sync(() => {
      const base = { q: '', stage: 'all', project: '', kind: 'all', needs: '', thread: '' } as const
      assert.deepStrictEqual(
        WorkRows.visible(board, { ...base, needs: 'yes' }).map(each => each.id),
        ['ak000003'],
        'a landed ask needs no one: only the un-landed decision is the person’s',
      )
      assert.deepStrictEqual(
        WorkRows.kindOptions.map(option => option.label),
        ['All', 'Items', 'Asks'],
        'an ask is a request the owner made, not a question: the kind filter says Asks as the Asks source does',
      )
      assert.deepStrictEqual(
        WorkRows.visible(board, { ...base, kind: 'ask', project: '/dev/other' }).map(each => each.id),
        ['ak000002'],
      )
      assert.deepStrictEqual(
        WorkRows.visible(board, { ...base, stage: 'landed' }).map(each => each.id),
        ['tm000001', 'ak000001'],
      )
      assert.deepStrictEqual(
        WorkRows.visible(board, { ...base, thread: 't-1' }).map(each => each.id),
        ['tm000002'],
      )
      assert.deepStrictEqual(
        WorkRows.visible(board, { ...base, q: 'LONG' }).map(each => each.id),
        ['tm000002'],
        'the query matches the title',
      )
      assert.deepStrictEqual(
        WorkRows.visible(board, { ...base, q: 'asks' }).map(each => each.id),
        ['ak000001'],
        'and the workstream',
      )
      assert.deepStrictEqual(
        ['ak000002', '^AK000002'].map(q => WorkRows.visible(board, { ...base, q }).map(each => each.id)),
        [['ak000002'], ['ak000002']],
        'an id finds its row, written bare or as a plan line anchors it',
      )
    }),
  )

  it.effect('the changelog groups landed lines by day then project, and Copy writes them as Markdown', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        WorkRows.changelogDays(board.changelog, '').map(week => week.projects.map(group => group.entries.map(entry => entry.commit))),
        [[['aaaaaaaa1111']], [['cccccccc1111']]],
      )
      assert.strictEqual(
        WorkRows.changelogMarkdown(board, ''),
        '## Sun, Dec 6\n\n1. **Editor:** Highlighted lines stay lit\n\n## Fri, Nov 27\n\n1. **Files**\n\n   1. Reveal a file in Finder\n   2. Copy its path',
      )
    }),
  )

  it.effect('scene: the list groups rows by stage with a count, and says what the person owes and where a row waits', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-work-group', 'landed'))
        .toHaveText(/Landed\s*2/u)
        .expect(Locator.attr('data-work-group', 'queued'))
        .toHaveText(/Queued\s*1.*Minimap/u)
        .expect(Locator.attr('data-work-needs', 'decide'))
        .toHaveText('You')
        // Owner and age earn the row's space (council round 11): the thread holding a row is its owner.
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000002'), Locator.attr('data-work-owner')))
        .toHaveAttribute('data-work-owner', 'Wrap lines')
        .expect(Locator.inside(Locator.attr('data-work-row', 'ak000001'), Locator.attr('data-work-age')))
        .toHaveText('2d')
        .expect(Locator.inside(Locator.attr('data-work-row', 'ak000003'), Locator.attr('data-work-age')))
        .toHaveText('waiting 2d')
        .expect(Locator.attr('data-work-queue', '2'))
        .toHaveText('#2 to land')
        .expect(Locator.attr('data-work-board'))
        .toBeAbsent()
    }),
  )

  it.effect('the source label leaves the rows when most visible rows share one plan, and the sheet drops the title it repeats', () =>
    Effect.sync(() => {
      const samePlan = rows.map(each => ({ ...each, plan: { id: 'pn000001', title: 'Highlighting' } }))
      assert.strictEqual(WorkRows.majoritySource(samePlan), 'Highlighting', 'one plan for every row: named once')
      const mixed = [
        row({ id: 'tm000020', text: 'One', stage: 'queued' }),
        row({ id: 'tm000021', text: 'Two', stage: 'queued' }),
        row({ id: 'tm000022', text: 'Three', stage: 'queued', plan: { id: 'pn000002', title: 'Other' } }),
      ]
      assert.strictEqual(WorkRows.majoritySource(mixed), 'Highlighting', 'two of three rows share one plan: named once')
      const three = [...mixed, row({ id: 'tm000023', text: 'Four', stage: 'queued', plan: null, workstream: { id: 'ws000002', title: 'Asks' } })]
      assert.strictEqual(WorkRows.majoritySource(three), null, 'half the rows, not most: every row keeps its source')
      assert.strictEqual(WorkRows.majoritySource([]), null)

      assert.strictEqual(
        WorkRows.sheetNote({ title: 'Minimap', note: 'Minimap \u2014 queue C; in agent-web-ux' }),
        'queue C; in agent-web-ux',
        'the sheet already says the title above the note',
      )
      assert.strictEqual(WorkRows.sheetNote({ title: 'Wrap long lines', note: 'Wrap long lines' }), '', 'a note that only repeats the title is dropped')
      assert.strictEqual(WorkRows.sheetNote({ title: 'Plain', note: 'a note with no title' }), 'a note with no title')

      const rowById = (id: string): BoardRow => {
        const found = rows.find(each => each.id === id)
        assert.ok(found !== undefined)
        return found
      }
      const waiting = rowById('tm000002')
      assert.deepStrictEqual(
        WorkRows.sheetFacts(waiting).map(fact => fact.key),
        ['stage', 'source', 'file', 'id'],
        'the age is the sheet’s own `last changed` line (council round 20) and its thread is a row of Threads: neither is a strip fact',
      )
      const landed = rowById('tm000001')
      assert.deepStrictEqual(
        WorkRows.sheetFacts(landed).map(fact => fact.key),
        ['stage', 'source', 'file', 'id'],
        'no owner is invented when no thread holds it and it waits on nobody: the strip drops it',
      )
      assert.strictEqual(WorkRows.sheetFacts(rowById('ak000003')).find(fact => fact.key === 'owner')?.value, 'You')
    }),
  )

  it.effect('scene: a group with no majority source names every row’s source, the first row’s too', () =>
    Effect.gen(function* () {
      const plans = ['Alpha', 'Beta', 'Gamma'].map((title, index) =>
        row({ id: `bt00000${String(index)}`, text: `Built ${title}`, stage: 'built', plan: { id: `pn00000${String(index)}`, title } }),
      )
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: plans }, now }))
        .expect(Locator.inside(Locator.attr('data-work-row', 'bt000000'), Locator.attr('data-work-source')))
        .toHaveText('Alpha')
        .expect(Locator.attr('data-work-source'))
        .toHaveCount(3)
    }),
  )

  it.effect('the sheet’s Related block and a queued row’s place come from the plan it belongs to', () =>
    Effect.sync(() => {
      const ledger = Array.from({ length: 5 }, (_, index) =>
        row({ id: `nw0000${String(index)}`, text: `Line ${String(index)}`, stage: 'queued', line: 10 + index }),
      )
      const chosen = ledger[2]
      assert.ok(chosen !== undefined)
      assert.deepStrictEqual(
        WorkRows.relatedOf(ledger, chosen).map(each => each.id),
        ['nw00000', 'nw00001', 'nw00003'],
        'at most three, nearest by line, back in plan order',
      )
      assert.deepStrictEqual(WorkRows.placeOf(ledger, chosen), { position: 3, label: 'plan' })
      const ask = row({ id: 'ak000010', kind: 'ask', text: 'An ask', stage: 'queued', plan: null, path: '/dev/notrecode/plans/work/asks.md' })
      assert.deepStrictEqual(WorkRows.placeOf([ask, ...ledger], ask), { position: 1, label: 'Files panel' })
      assert.strictEqual(WorkRows.placeOf([chosen], row({ ...chosen, key: '/dev/notrecode:missing', id: 'missing' })), null)
    }),
  )

  it.effect('a rank and the Related rows count within one project: two projects’ ledgers of one path never mix', () =>
    Effect.sync(() => {
      const here = row({ id: 'tm000030', text: 'Here', stage: 'queued', plan: null, line: 5 })
      const there = row({ id: 'tm000031', text: 'There', stage: 'queued', plan: null, line: 1, project: '/dev/other', key: '/dev/other:tm000031' })
      assert.strictEqual(WorkRows.placeOf([here, there], here)?.position, 1, 'the other project’s line 1 is not ahead of it')
      assert.deepStrictEqual(WorkRows.relatedOf([here, there], here), [], 'the other project’s ledger is not related')
    }),
  )

  it.effect('scene: Queued reads plan by plan in rank order, and a rank two plans share names its plan', () =>
    Effect.gen(function* () {
      const ledger = { id: 'xrv1n37s', title: 'Open work ledger, 2026-12-07', short: 'Ledger' } as const
      const queued: ReadonlyArray<BoardRow> = [
        row({ id: 'qa000004', text: 'Ledger four', stage: 'queued', plan: ledger, path: 'plans/work/open.md', line: 40 }),
        row({ id: 'qa000003', text: 'Ledger three', stage: 'queued', plan: ledger, path: 'plans/work/open.md', line: 30 }),
        row({ id: 'qb000004', text: 'Roadmap four', stage: 'queued', plan: { id: 'pn000009', title: 'Roadmap' }, path: 'plans/work/road.md', line: 4 }),
        row({ id: 'qa000001', text: 'Ledger one', stage: 'queued', plan: ledger, path: 'plans/work/open.md', line: 10 }),
        row({ id: 'qa000002', text: 'Ledger two', stage: 'queued', plan: ledger, path: 'plans/work/open.md', line: 20 }),
        ...Array.from({ length: 3 }, (_, index) =>
          row({
            id: `qb00000${String(index + 1)}`,
            text: `Roadmap ${String(index + 1)}`,
            stage: 'landed',
            plan: { id: 'pn000009', title: 'Roadmap' },
            path: 'plans/work/road.md',
            line: index + 1,
          }),
        ),
      ]
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: queued }, now }))
      assert.deepStrictEqual(
        WorkRows.drawnOrder(queued, { expanded: [], item: '' })
          .filter(each => each.stage === 'queued')
          .map(each => each.id),
        ['qa000001', 'qa000002', 'qa000003', 'qa000004', 'qb000004'],
        'plan by plan by name, each in its rank order, never #4, #3, #1, #2',
      )
      // Two plans in one group (council round 19): no bare duplicate `#4`, the plan-by-plan order carries the rank; only
      // the row from another source than most of the group's names it. The rail keeps every slot, empty (round 20).
      s.expect(Locator.inside(Locator.attr('data-work-group', 'queued'), Locator.attr('data-work-place')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-work-group', 'queued'), Locator.attr('data-work-meta-age')))
        .toHaveCount(5)
        .expect(Locator.inside(Locator.attr('data-work-row', 'qa000004'), Locator.attr('data-work-meta-age')))
        .toHaveText('')
        .expect(Locator.inside(Locator.attr('data-work-row', 'qb000004'), Locator.attr('data-work-source')))
        .toHaveText('Roadmap')
        .expect(Locator.inside(Locator.attr('data-work-row', 'qa000004'), Locator.attr('data-work-source')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-work-row', 'qa000001'), Locator.attr('data-work-meta-source')))
        .toExist()
      // One plan in the group: its rows rank bare, #1 on.
      const one = yield* workScene()
      one
        .resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: queued.filter(each => each.id.startsWith('qa')) }, now }))
        .expect(Locator.inside(Locator.attr('data-work-row', 'qa000001'), Locator.attr('data-work-place')))
        .toHaveText('#1')
        .expect(Locator.inside(Locator.attr('data-work-row', 'qa000004'), Locator.attr('data-work-place')))
        .toHaveText('#4')
        .expect(Locator.attr('data-work-source'))
        .toBeAbsent()
    }),
  )

  // Owner 2026-12-19 (ask mq6g47q2): drag a queued item to reorder its plan, with the context column's grip and the AI
  // accounts' drop edge.
  it.effect('scene: a queued row drags by its grip within its plan, reorders at once, and puts the order back when the write fails', () =>
    Effect.gen(function* () {
      const plan = { id: 'pn000007', title: 'Queue' } as const
      const queued: ReadonlyArray<BoardRow> = [
        row({ id: 'qa000001', text: 'First', stage: 'queued', plan, path: 'plans/work/queue.md', line: 6 }),
        row({ id: 'qa000002', text: 'Second', stage: 'queued', plan, path: 'plans/work/queue.md', line: 8 }),
        row({ id: 'qa000003', text: 'Third', stage: 'queued', plan, path: 'plans/work/queue.md', line: 9 }),
      ]
      const dragOf = (id: string) => Locator.attr('data-work-drag', id)
      const placeOf = (id: string) => Locator.inside(Locator.attr('data-work-row', id), Locator.attr('data-work-place'))
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: queued }, now }))
        .expect(Locator.inside(dragOf('qa000001'), Locator.attr('data-work-grip')))
        .toExist()
        .fire(dragOf('qa000003'), 'dragstart')
        .expect(dragOf('qa000003'))
        .toHaveAttribute('data-dragging', '')
        .fire(dragOf('qa000001'), 'dragover', { x: 10, y: 40, width: 400, height: 48 })
        .expect(dragOf('qa000001'))
        .toHaveAttribute('data-drop-edge', 'after')
        .fire(dragOf('qa000001'), 'dragover', { x: 10, y: 4, width: 400, height: 48 })
        .expect(dragOf('qa000001'))
        .toHaveAttribute('data-drop-edge', 'before')
        .fire(dragOf('qa000003'), 'dragover', { x: 10, y: 4, width: 400, height: 48 })
        .expect(dragOf('qa000003'))
        .toHaveAttribute('data-drop-edge', false)
        .drop(dragOf('qa000001'), { data: { 'application/x-notrecode-work-item': '/dev/notrecode:qa000003' }, y: 4, height: 48 })
        .expectExact(MoveItem.make({ root: '/dev/notrecode', id: 'qa000003', target: 'qa000001', edge: 'before' }))
        .expect(placeOf('qa000003'))
        .toHaveText('#1')
        .expect(placeOf('qa000001'))
        .toHaveText('#2')
        .expect(dragOf('qa000001'))
        .toHaveAttribute('data-drop-edge', false)
        .keepPending(MoveItem)
        .fire(dragOf('qa000003'), 'dragend', { dropped: true })
        .expect(dragOf('qa000003'))
        .toHaveAttribute('data-dragging', false)
        .resolve(MoveItem, WorkMessage.MoveFailed({ message: 'the asks file could not be read or written' }))
        .expect(placeOf('qa000003'))
        .toHaveText('#3')
        .expect(Locator.attr('data-work-notice', ''))
        .toHaveText(/could not be read or written/u)
        // The failed move reads the board again; the reason it failed stays on screen until the next drop or Refresh.
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: queued }, now }))
        .expect(Locator.attr('data-work-notice', ''))
        .toHaveText(/could not be read or written/u)
        // A row of another stage is no drop target: only a queued row reorders.
        .expect(dragOf('tm000002'))
        .toBeAbsent()

      const other = yield* workScene()
      other
        .resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(
          LoadBoard,
          WorkMessage.Loaded({
            board: { ...board, rows: [...queued, row({ id: 'qb000001', text: 'Elsewhere', stage: 'queued', path: 'plans/work/files.md', line: 3 })] },
            now,
          }),
        )
        .fire(dragOf('qa000002'), 'dragstart')
        .fire(dragOf('qb000001'), 'dragover', { x: 10, y: 4, width: 400, height: 48 })
        .expect(dragOf('qb000001'))
        .toHaveAttribute('data-drop-edge', false)
        .drop(dragOf('qb000001'), { data: { 'application/x-notrecode-work-item': '/dev/notrecode:qa000002' }, y: 4, height: 48 })
      assert.isFalse(
        other.pending.some(entry => entry.command.name === 'work-island/MoveItem'),
        'another plan’s row never takes the drop',
      )
      // A written move reads the board again: the file's lines, not the guess, number the rows.
      s.drop(dragOf('qa000002'), { data: { 'application/x-notrecode-work-item': '/dev/notrecode:qa000001' }, y: 40, height: 48 })
        .expectExact(MoveItem.make({ root: '/dev/notrecode', id: 'qa000001', target: 'qa000002', edge: 'after' }))
        .resolve(MoveItem, WorkMessage.Moved())
        .expectExact(LoadBoard.make({ window: '7d' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: queued }, now }))
    }),
  )

  it.effect('a plan’s declared short label names its rows, else its first word unless that word reads as a status', () =>
    Effect.sync(() => {
      assert.strictEqual(
        WorkRows.sourceShort(
          row({ id: 'sl000001', text: 'One', stage: 'queued', plan: { id: 'pn000001', title: 'Open work ledger, 2026-12-07', short: 'Ledger' } }),
        ),
        'Ledger',
      )
      assert.strictEqual(
        WorkRows.sourceShort(row({ id: 'sl000002', text: 'Two', stage: 'queued', plan: { id: 'pn000001', title: 'Open work ledger, 2026-12-07' } })),
        'Ledger',
      )
      assert.strictEqual(
        WorkRows.sourceShort(row({ id: 'sl000003', text: 'Three', stage: 'queued', plan: { id: 'pn000001', title: 'Highlighting rules' } })),
        'Highlighting',
      )
      assert.strictEqual(WorkRows.sourceShort(row({ id: 'sl000004', text: 'Four', stage: 'queued', plan: { id: 'pn000001', title: 'Done' } })), 'Done')
    }),
  )

  it.effect('scene: the sheet shows the item’s description, folds a long one under Show all, and Related stages as neutral chips', () =>
    Effect.gen(function* () {
      const described = rows.map(each => (each.id === 'tm000003' ? { ...each, body: 'Draw a minimap beside the file.\nIt follows the scroll.' } : each))
      const s = yield* workScene()
      s.resolve(workUrl.reading, { ...workUrl.defaults, item: '/dev/notrecode:tm000003' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: described }, now }))
        .expect(Locator.inside(Locator.attr('data-work-section', 'description'), Locator.attr('data-work-detail-body')))
        .toHaveCount(2)
        // A short description is whole: no fold.
        .expect(Locator.attr('data-work-section-toggle', 'description'))
        .toBeAbsent()
        // Every Related stage is the one neutral chip (council round 20): an amber In progress beside a grey Queued read as two languages.
        .expect(Locator.attr('data-work-related-stage', 'landed'))
        .toHaveText('Landed')
        .expect(Locator.attr('data-work-related-stage', 'landed'))
        .toHaveAttribute('class', new RegExp(`^${panelClasses.chip.split(' ').join(' ')} `, 'u'))
        .expect(Locator.attr('data-work-related-stage', 'in-progress'))
        .toHaveAttribute('class', new RegExp(`^${panelClasses.chip.split(' ').join(' ')} `, 'u'))
      const long = Array.from({ length: 8 }, (_, index) => `Line ${String(index + 1)} of the plan excerpt.`).join('\n')
      const longRows = rows.map(each => (each.id === 'tm000003' ? { ...each, body: long } : each))
      const folded = yield* workScene()
      folded
        .resolve(workUrl.reading, { ...workUrl.defaults, item: '/dev/notrecode:tm000003' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: longRows }, now }))
        .expect(Locator.attr('data-work-detail-body'))
        .toHaveCount(4)
        .expect(Locator.attr('data-work-section-toggle', 'description'))
        .toHaveText('Show all')
        .click(Locator.attr('data-work-section-toggle', 'description'))
        .expect(Locator.attr('data-work-detail-body'))
        .toHaveCount(8)
        .expect(Locator.attr('data-work-section-toggle', 'description'))
        .toHaveText('Show less')
      // An item with no description says so, quietly, instead of leaving the sheet's body empty.
      const bare = yield* workScene()
      bare
        .resolve(workUrl.reading, { ...workUrl.defaults, item: '/dev/notrecode:tm000002' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
        .expect(Locator.attr('data-work-detail-body', 'none'))
        .toHaveText('No description')
        // No date known: no `last changed` line, never an invented one.
        .expect(Locator.attr('data-work-changed'))
        .toBeAbsent()
      const dated = yield* workScene()
      dated
        .resolve(workUrl.reading, { ...workUrl.defaults, item: '/dev/notrecode:tm000001' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
        .expect(Locator.attr('data-work-changed'))
        .toHaveText('last changed 1d ago')
    }),
  )

  it.effect('scene: a row shows its clean title, never its author status or the Markdown it was written in', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.inside(Locator.attr('data-work-row', 'tm000003'), Locator.attr('data-work-text')))
        .toHaveText('Minimap')
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000003'), Locator.attr('data-work-status')))
        .toHaveText('')
        .click(Locator.attr('data-work-row', 'tm000003'))
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-detail-title'))
        .toHaveText('Minimap')
        // The plumbing waits folded under Details at the sheet's end (council round 19).
        .expect(Locator.attr('data-work-details'))
        .toBeAbsent()
        .click(Locator.attr('data-work-section-toggle', 'details'))
        // The note drops the title the sheet already shows above it; raw ledger shorthand is a quiet Note property in
        // the strip, never a body section (council round 18).
        .expect(Locator.inside(Locator.attr('data-work-fact', 'ledger'), Locator.attr('data-work-fact-text')))
        .toHaveText('queue C; in agent-web-ux')
        .expect(Locator.text('queue C; in agent-web-ux'))
        .toHaveCount(1)
        // The sheet heads with the kind's glyph and the title; the id is a copyable property, not the header.
        .expect(Locator.attr('data-work-detail-kind', 'item'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-work-fact', 'id'), Locator.attr('data-work-fact-text')))
        .toHaveText('tm000003')
    }),
  )

  // The panel redraws on a fresh read of its board and on a move of its address: neither folds what the person opened.
  it.effect('scene: Details stays open when the panel redraws, on a changed item and on a new address', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const details = Locator.attr('data-work-details')
      const moved: BoardView = { ...board, rows: rows.map(each => (each.id === 'tm000002' ? { ...each, title: 'Wrap every long line' } : each)) }
      s.click(Locator.attr('data-work-row', 'tm000002'))
        .resolve(workUrl.writing, undefined)
        .expect(details)
        .toBeAbsent()
        .click(Locator.attr('data-work-section-toggle', 'details'))
        .expect(details)
        .toExist()
        .click(Locator.attr('data-work-action', 'refresh'))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: moved, now: now + 60_000 }))
        .expect(Locator.attr('data-work-detail-title'))
        .toHaveText('Wrap every long line')
        .expect(details)
        .toExist()
      s.subscription('workUrl', WorkMessage.ReadUrl({ values: { ...workUrl.defaults, item: '/dev/notrecode:tm000002', q: 'line' } }))
      s.expect(details)
        .toExist()
        // One press still folds it: the redraws left nothing that swallows it.
        .click(Locator.attr('data-work-section-toggle', 'details'))
        .expect(details)
        .toBeAbsent()
    }),
  )

  it.effect('scene: a shared plan is named once in the page header, not in every row’s meta column', () =>
    Effect.gen(function* () {
      const same: BoardView = { ...board, rows: rows.map(each => ({ ...each, plan: { id: 'pn000001', title: 'Highlighting' } })) }
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: same, now }))
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Highlighting')))
        .toExist()
        .expect(Locator.attr('data-work-source'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-row-meta'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000001'), Locator.attr('data-work-age')))
        .toHaveText('1d')
    }),
  )

  it.effect('scene: another plugin draws its part in an item sheet and may open a panel, and nothing is left of it once it is off', () =>
    Effect.gen(function* () {
      const before = slotSource()
      let on = true
      const asked: Array<Readonly<Record<string, string>>> = []
      pageSlots.provide({
        ordered: (slot, params) => {
          if (slot !== 'workstream.item' || !on) return []
          asked.push(params)
          return [{ id: 'demo.item' }]
        },
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const place = Locator.attr('data-work-item-slot')
      const s = yield* opened()
      s.expect(place).toBeAbsent()
      s.click(Locator.attr('data-work-row', 'tm000002')).resolve(workUrl.writing, undefined)
      s.expect(Locator.inside(place, Locator.attr('data-slot-item', 'demo.item'))).toExist()
      const params = { id: 'tm000002', project: '/dev/notrecode', kind: 'item' }
      assert.deepStrictEqual(asked.at(-1), params)

      const child = slotItemChild('workstream.item', 'demo.item', params)
      const key = 'place:/dev/notrecode:tm000002:demo.item'
      const open = IslandEvents.OpenPanel({ kind: 'demo', params: { id: 'tm000002' } })
      // The panel's title stays its own.
      s.childEmit(child, key, IslandEvents.TitleChanged({ title: 'Mine' }))
      s.childEmit(child, key, open).emitted(open)

      on = false
      s.subscription('registry', WorkMessage.RegistryChanged({ version: 2 }))
      s.expect(place).toBeAbsent()
      s.expect(Locator.attr('data-work-section', 'threads')).toExist()
    }).pipe(Effect.scoped),
  )

  it.effect('scene: the detail is a full-height sheet whose property strip leaves out what nobody knows', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-work-row', 'tm000002'))
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-detail', 'tm000002'))
        .toHaveAttribute('data-work-sheet', 'true')
      // Title, then the key strip (Stage), then content; Source, File and Id fold under Details (council round 19).
      s.expect(Locator.inside(Locator.attr('data-work-props'), Locator.attr('data-work-prop', 'source'))).toBeAbsent()
      s.expect(Locator.attr('data-work-section', 'details')).toHaveText(/^Details3$/u)
      s.click(Locator.attr('data-work-section-toggle', 'details'))
      s.expect(Locator.inside(Locator.attr('data-work-details'), Locator.attr('data-work-prop', 'file'))).toExist()
      for (const fact of ['stage', 'source', 'file']) s.expect(Locator.attr('data-work-fact', fact)).toHaveText(fact === 'file' ? /files\.md:3/u : /./u)
      s.expect(Locator.attr('data-work-fact', 'stage')).toHaveText('In progress')
      // The thread on it is named by the Threads section alone, never a second time as an owner.
      s.expect(Locator.attr('data-work-fact', 'owner')).toBeAbsent()
      // One strip of properties near the top (council round 16): each label is for screen readers and in the value's tip.
      s.expect(Locator.inside(Locator.attr('data-work-props'), Locator.attr('data-work-prop', 'stage'))).toHaveText(/^Stage/u)
      s.expect(Locator.attr('data-work-fact', 'source')).toHaveAttribute('data-tip', 'Source')
      s.expect(Locator.attr('data-work-action', 'copy-id')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-work-prop', 'id'), Locator.text('Id'))).toExist()
      // Its threads are rows of their own, each one a press away.
      s.expect(Locator.attr('data-work-section', 'threads')).toExist()
      // Related fills the sheet with the plan's other rows, each one a way to open it.
      s.expect(Locator.attr('data-work-related')).toExist()
      // An unknown Age is left out of the strip, no dash and no clock (council round 16).
      s.expect(Locator.attr('data-work-fact', 'age')).toBeAbsent()
      // A note that only repeats the title is not drawn either: the description says it has none.
      s.expect(Locator.attr('data-work-detail-body', 'none')).toHaveText('No description')
      // An open sheet overlays the list: the rows keep their x and width, so nothing reflows under the sheet.
      s.expect(Locator.attr('data-work-under-sheet')).toBeAbsent()
      // The rows keep their chips under an open sheet: the title gives way, never a chip (council round 12).
      s.expect(Locator.inside(Locator.attr('data-work-row', 'tm000002'), Locator.attr('data-work-owner'))).toExist()
      // Every value is whole, after its icon: the source is its full title, never a clipped one (council round 12).
      s.expect(Locator.inside(Locator.attr('data-work-fact', 'source'), Locator.attr('data-work-fact-text'))).toHaveText('Highlighting')
      // Under Related, the item's activity: the thread on it.
      s.expect(Locator.inside(Locator.attr('data-work-activity-section'), Locator.attr('data-work-thread', 't-1'))).toExist()
      // Related and Activity fold from their heads, which carry their counts (council round 16); the fold is kept.
      s.expect(Locator.attr('data-work-section-toggle', 'activity'))
        .toHaveText('Activity1')
        .click(Locator.attr('data-work-section-toggle', 'activity'))
        .expect(Locator.attr('data-work-thread', 't-1'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-section-toggle', 'activity'))
        .toHaveAttribute('aria-expanded', 'false')
        .click(Locator.attr('data-work-section-toggle', 'activity'))
        .expect(Locator.attr('data-work-thread', 't-1'))
        .toExist()
      // An unheld item has no Owner in its strip at all (council round 16): no dash, no empty tile.
      const unheld = yield* opened({ item: '/dev/notrecode:tm000003' })
      unheld.expect(Locator.attr('data-work-fact', 'owner')).toBeAbsent()
    }),
  )

  it.effect('scene: the sheet names the questions an item waits on, and an item that waits on none draws no section', () =>
    Effect.gen(function* () {
      const waiting = row({
        id: 'tm000030',
        text: 'Ship it behind a flag?',
        stage: 'in-progress',
        waitingQuestions: [
          { id: 'q:5f0a1c2d3e4f', question: 'Ship on Friday?' },
          { id: 'q:7a1b2c3d4e5f', question: 'Keep the old API?' },
        ],
      })
      const withWaiting: BoardView = { ...board, rows: [...rows, waiting] }
      const s = yield* workScene()
      s.resolve(workUrl.reading, { ...workUrl.defaults, item: '/dev/notrecode:tm000030' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: withWaiting, now }))
        .expect(Locator.attr('data-work-detail', 'tm000030'))
        .toHaveAttribute('data-work-sheet', 'true')
      // The questions come before Related: the answer is what unblocks the item, so it reads first.
      s.expect(Locator.attr('data-work-section', 'waiting-questions')).toHaveText(/Waiting on your answer\s*2/u)
      s.expect(Locator.attr('data-work-waiting-question', 'q:5f0a1c2d3e4f')).toHaveText(/Ship on Friday\?/u)
      s.expect(Locator.attr('data-work-waiting-question', 'q:7a1b2c3d4e5f')).toHaveText(/Keep the old API\?/u)
      // An item no question links to draws nothing: no empty heading, no count of zero.
      const none = yield* opened({ item: '/dev/notrecode:tm000001' })
      none.expect(Locator.attr('data-work-section', 'waiting-questions')).toBeAbsent()
    }),
  )

  it.effect("the sheet's Activity reads the item's history: who changed what, old → new, newest first, commits apart", () =>
    Effect.gen(function* () {
      const change = (over: Partial<HistoryEntry> & Pick<HistoryEntry, 'id' | 'at' | 'field'>): HistoryEntry => ({
        project: '/dev/notrecode',
        item: 'tm000001',
        title: 'A status chip opens the panel',
        before: null,
        after: null,
        actor: { kind: 'human', id: 'local', name: 'local', onBehalfOf: null },
        source: 'operation',
        operation: 'workstream.link',
        commit: null,
        channel: 'web',
        thread: null,
        ...over,
      })
      const s = yield* opened({ item: '/dev/notrecode:tm000001' })
      s.expectHas(LoadHistory.make({ root: '/dev/notrecode', item: 'tm000001', key: '/dev/notrecode:tm000001', window: '7d' }))
      s.expect(Locator.attr('data-work-change')).toBeAbsent()
      s.resolve(
        LoadHistory,
        WorkMessage.HistoryLoaded({
          key: '/dev/notrecode:tm000001',
          entries: [
            change({
              id: 'bbbbbbbb2222:0',
              at: now - 2 * hour,
              field: 'status',
              before: 'In flight',
              after: 'Landed',
              actor: { kind: 'commit', id: 'ada@example.invalid', name: 'Ada', onBehalfOf: null },
              source: 'commit',
              operation: null,
              commit: { id: 'bbbbbbbb2222', title: 'docs(plans): highlight landed' },
            }),
            change({
              id: 'op:2',
              at: now - 3 * hour,
              field: 'thread',
              after: 't-1',
              actor: { kind: 'agent', id: 'agent:coder', name: 'agent:coder', onBehalfOf: null },
            }),
            change({ id: 'op:1', at: now - 40 * hour, field: 'text', before: 'Highlight lines', after: 'Highlighted lines stay lit' }),
          ],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-work-change', 'status'), Locator.attr('data-work-change-actor', 'commit'))).toHaveText('Ada')
      s.expect(Locator.attr('data-work-change', 'status')).toHaveText(/Ada changed status In flight → Landed/u)
      s.expect(Locator.attr('data-work-change-commit', 'bbbbbbbb2222')).toHaveAttribute('data-tip', 'From bbbbbbbb: docs(plans): highlight landed')
      // A reworded line folds its old and new words under the row.
      s.expect(Locator.attr('data-work-change', 'text')).toHaveText(/You reworded it/u)
      // The commit the item's trailer names keeps its row in the same timeline, after the newer changes.
      s.expect(Locator.inside(Locator.attr('data-work-activity-section'), Locator.attr('data-work-commit', 'aaaaaaaa1111'))).toExist()
      s.expect(Locator.attr('data-work-section-toggle', 'activity')).toHaveText('Activity4')
      // The linked thread reads as one row, the agent's link, and opens the thread.
      s.expect(Locator.attr('data-work-thread', 't-1')).toHaveText(/coder linked t-1/u)
    }),
  )

  it.effect('scene: the meta column stays on a row that keeps its own source and age', () =>
    Effect.gen(function* () {
      const bare = { ...board, rows: [row({ id: 'tm000010', text: 'Bare line', stage: 'queued' })] }
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: bare, now }))
        .expect(Locator.attr('data-work-row', 'tm000010'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000010'), Locator.attr('data-work-row-meta')))
        .toExist()
        // One row on one plan: the header names it, the row keeps only what differs per row.
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000010'), Locator.attr('data-work-source')))
        .toBeAbsent()
        // With no date the right column holds the line's bare place in its plan (council round 16), never an invented age.
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000010'), Locator.attr('data-work-age')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'tm000010'), Locator.attr('data-work-meta-age')), Locator.attr('data-work-place')))
        .toHaveText('#1')
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000010'), Locator.attr('data-work-text')))
        .toHaveText('Bare line')
    }),
  )

  it.effect('scene: a lane draws every card and scrolls, and says N more below only while cards wait under its end', () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 35 }, (_, index) =>
        row({ id: `nw0000${String(index).padStart(2, '0')}`, text: `Queued line ${String(index)}`, stage: 'queued' }),
      )
      const long: BoardView = { ...board, rows: many, counts: { ...board.counts, queued: 35 } }
      const s = yield* workScene()
      s.resolve(workUrl.reading, { ...workUrl.defaults, view: 'board' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: long, now }))
      // Cards fit their content (council round 20): every third card is a two-line 140 px card, the rest 100 px.
      const tall = (index: number) => (index % 3 === 0 ? 140 : 100)
      measured(s, 1, 10, tall)
        // No in-lane Show N more (council round 19): every card is drawn, the lane scrolls.
        .expect(Locator.attr('data-work-more'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-card'))
        .toHaveCount(35)
        // 1254 px of lane hold cards whose tops sit at 0, 146, 252, 358, 504, ... : the first 11 start inside it.
        .expect(Locator.attr('data-work-lane-rest', '24'))
        .toHaveText('24 more below')
        .expect(Locator.attr('data-work-cards'))
        .toHaveAttribute('data-work-more-below', 'true')
        .fire(Locator.attr('data-work-cards'), 'scroll', { top: 4000, left: 0 })
      measured(s, 1, 10, tall)
        // At the lane's end the hint and the fade go: nothing waits below.
        .expect(Locator.attr('data-work-lane-rest'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-cards'))
        .toHaveAttribute('data-work-more-below', 'false')
      const heights = Array.from({ length: 35 }, (_, index) => tall(index))
      assert.strictEqual(WorkRows.laneHidden({ heights, total: 35, top: 146, height: 1254 }), 23, 'one tall card scrolled past: 23 below')
      assert.strictEqual(WorkRows.laneHidden({ heights: [100, 100, 100], total: 3, top: 0, height: 1254 }), 0, 'a short lane hides nothing')
      assert.strictEqual(WorkRows.laneHidden({ heights: [100, 100], total: 35, top: 0, height: 1254 }), null, 'unmeasured cards: unknown, never a guess')
      // A browser rounds `scrollTop` to whole pixels while the lane's box can be fractional: its end is a few tenths short.
      assert.strictEqual(
        WorkRows.laneHidden({ heights: [120, 120, 120, 120, 120, 120], total: 6, top: 377, height: 372.4 }),
        0,
        'a lane scrolled to its end hides nothing',
      )
    }),
  )

  it.effect('scene: a lane keeps its scrolled place through Refresh and a filter keystroke, and measures its cards again at a new width', () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 35 }, (_, index) =>
        row({ id: `nw0000${String(index).padStart(2, '0')}`, text: `Queued line ${String(index)}`, stage: 'queued' }),
      )
      const long: BoardView = { ...board, rows: many, counts: { ...board.counts, queued: 35 } }
      const s = yield* workScene()
      s.resolve(workUrl.reading, { ...workUrl.defaults, view: 'board' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: long, now }))
      measured(s, 1, 10).fire(Locator.attr('data-work-cards'), 'scroll', { top: 4000, left: 0 })
      measured(s, 1, 10)
        .expect(Locator.attr('data-work-lane-rest'))
        .toBeAbsent()
        // The lane's DOM keeps its scrollTop through a read and a keystroke: so does its count.
        .click(Locator.attr('data-work-action', 'refresh'))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: long, now }))
        .resolve(LoadSources, WorkMessage.SourcesLoaded({ sources: [] }))
      measured(s, 1, 10)
        .expect(Locator.attr('data-work-lane-rest'))
        .toBeAbsent()
        .type(Locator.attr('data-work-search'), 'Queued')
        .resolve(workUrl.writing, undefined)
      measured(s, 1, 10)
        .expect(Locator.attr('data-work-lane-rest'))
        .toBeAbsent()
        // A narrower lane wraps its titles: the heights it measured at the old width no longer count.
        .fire(Locator.attr('data-work-cards'), 'scroll', { top: 0, left: 0 })
        .resolve(HtmlCommand.Measure, Option.some({ x: 0, y: 0, width: 160, height: 1254, top: 0, right: 160, bottom: 1254, left: 0 }))
      for (let index = 0; s.pending.length > 0; index += 1) s.resolve(HtmlCommand.Measure, rect(200))
      // 1254 px hold cards whose tops sit at 0, 206, ..., 1236: seven start inside it.
      s.expect(Locator.attr('data-work-lane-rest', '28')).toHaveText('28 more below')
    }),
  )

  it.effect('scene: j and k walk the rows in drawn order, Enter peeks, the peek follows the caret and Escape closes it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const first = Locator.attr('data-work-row', 'tm000003')
      const second = Locator.attr('data-work-row', 'tm000002')
      s.focus(first)
        .expect(first)
        .toHaveAttribute('data-caret', 'true')
        .keydown(first, 'j')
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(second)
        .toHaveAttribute('data-caret', 'true')
        .keydown(second, 'Enter')
        .expectHas(workUrl.save({ ...workUrl.defaults, item: '/dev/notrecode:tm000002' }))
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-detail', 'tm000002'))
        .toExist()
        .keydown(second, 'k')
        .resolve(workUrl.writing, undefined)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-work-detail', 'tm000003'))
        .toExist()
        .keydown(first, 'Escape')
        .resolve(workUrl.writing, undefined)
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-work-detail'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-row', 'tm000003'))
        .toHaveAttribute('data-caret', 'true')
    }),
  )

  it.effect('scene: Enter on a button that is not a row presses that button, and j/k wait while Filters is open', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const closeAsk = Locator.attr('data-work-footer-action', 'close-ask')
      s.click(Locator.attr('data-work-row', 'ak000001'))
        .resolve(workUrl.writing, undefined)
        .keydown(closeAsk, 'Enter')
        .expectIgnored()
        .click(closeAsk)
        .expect(Locator.attr('data-work-words'))
        .toExist()
      const filters = yield* opened({ kind: 'ask' })
      filters
        .click(Locator.attr('data-work-filters', '1'))
        .keydown(Locator.attr('data-work-filters-done'), 'j')
        .expectIgnored()
        .keydown(Locator.attr('data-work-filters-done'), 'Escape')
        .expect(Locator.attr('data-work-filters-layer'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Queued draws its 12 newest rows and a Show N more last row for the rest, and j/k never walk into the hidden ones', () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 35 }, (_, index) =>
        row({ id: `nw0000${String(index).padStart(2, '0')}`, text: `Queued line ${String(index)}`, stage: 'queued' }),
      )
      const long: BoardView = { ...board, rows: many, counts: { ...board.counts, queued: 35 } }
      assert.strictEqual(WorkRows.drawnOrder(many, { expanded: [], item: '' }).length, 12)
      assert.strictEqual(WorkRows.drawnOrder(many, { expanded: [], item: '/dev/notrecode:nw000033' }).length, 34, 'the open row stays drawn')
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: long, now }))
        .expect(Locator.attr('data-work-row', 'nw000034'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-more', 'queued'))
        .toHaveText('Show 23 more')
        // The Show N more is the group's last row, inside its group (council round 16).
        .expect(Locator.inside(Locator.attr('data-work-group', 'queued'), Locator.attr('data-work-more', 'queued')))
        .toExist()
        .click(Locator.attr('data-work-more', 'queued'))
        .expect(Locator.attr('data-work-row', 'nw000034'))
        .toExist()
        .expect(Locator.attr('data-work-more', 'queued'))
        .toBeAbsent()
      // A filter's foot counts the matches only while the list hides some of them (council round 16).
      const filtered = yield* workScene()
      filtered
        .resolve(workUrl.reading, { ...workUrl.defaults, q: 'Queued' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: long, now }))
        .expect(Locator.attr('data-work-results', '35'))
        .toHaveText('35 items')
        .click(Locator.attr('data-work-more', 'queued'))
        .expect(Locator.attr('data-work-results'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: every stage caps at 12 rows, and a group header folds its group out of the list and out of j/k', () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 25 }, (_, index) =>
        row({ id: `bt0000${String(index).padStart(2, '0')}`, text: `Built line ${String(index)}`, stage: 'built' }),
      )
      assert.strictEqual(WorkRows.drawnOrder(many, { expanded: [], item: '' }).length, 12, 'a built group caps like the queue')
      assert.strictEqual(WorkRows.drawnOrder(many, { expanded: [], item: '', collapsed: ['built'] }).length, 0, 'a folded group walks no row')
      const long: BoardView = { ...board, rows: many, counts: { ...board.counts, built: 25 } }
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: long, now }))
        .expect(Locator.attr('data-work-more', 'built'))
        .toHaveText('Show 13 more')
        .expect(Locator.attr('data-work-collapse', 'built'))
        .toHaveText('Built25')
        .click(Locator.attr('data-work-collapse', 'built'))
        .expect(Locator.attr('data-work-row', 'bt000000'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-more', 'built'))
        .toBeAbsent()
        .click(Locator.attr('data-work-collapse', 'built'))
        .expect(Locator.attr('data-work-row', 'bt000000'))
        .toExist()
    }),
  )

  it.effect('scene: j from a folded row steps past its group, and Escape on a row its group drew only while open focuses Show N more', () =>
    Effect.gen(function* () {
      const built = Array.from({ length: 25 }, (_, index) =>
        row({ id: `bt0000${String(index).padStart(2, '0')}`, text: `Built line ${String(index)}`, stage: 'built' }),
      )
      const around = [row({ id: 'qu000001', text: 'Queued one', stage: 'queued' }), ...built, row({ id: 'ld000001', text: 'Landed one', stage: 'landed' })]
      const long: BoardView = { ...board, rows: around }
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: long, now }))
        .focus(Locator.attr('data-work-row', 'bt000003'))
        .click(Locator.attr('data-work-collapse', 'built'))
        // The caret's row is folded away: j goes on below its group, not back to the top of the list.
        .keydown(Locator.attr('data-work-collapse', 'built'), 'j')
      assert.deepStrictEqual(focusing(s.pending), ['WorkRow-/dev/notrecode:ld000001'])
      s.resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-work-row', 'ld000001'))
        .toHaveAttribute('data-caret', 'true')
      const stretched = yield* workScene()
      stretched
        .resolve(workUrl.reading, { ...workUrl.defaults, item: '/dev/notrecode:bt000020' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: long, now }))
        .expect(Locator.attr('data-work-row', 'bt000020'))
        .toExist()
        .keydown(Locator.attr('data-work-row', 'bt000020'), 'Escape')
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-row', 'bt000020'))
        .toBeAbsent()
      assert.deepStrictEqual(focusing(stretched.pending), ['WorkGroupRest-built'], 'the row left with its sheet: Show N more holds the focus')
      stretched.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('scene: a row packs only the chips it has right after its title, never a reserved cell or a dash, and a visible fold', () =>
    Effect.gen(function* () {
      const s = yield* workScene()
      s.resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
        .expect(Locator.attr('data-work-row-meta'))
        .toHaveCount(board.rows.length)
        .expect(Locator.text('–'))
        .toBeAbsent()
        // Only the built row with a queue place carries that chip; its neighbour draws nothing in its place.
        .expect(Locator.inside(Locator.attr('data-work-group', 'built'), Locator.attr('data-work-queue')))
        .toHaveCount(1)
        .expect(Locator.inside(Locator.attr('data-work-group', 'queued'), Locator.attr('data-work-owner')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000003'), Locator.attr('data-work-kind')))
        .toBeAbsent()
        // A plain ask in a group that mixes sources draws no bare `Ask` chip: its source column already says so (council
        // round 18), one fact in one cell.
        .expect(Locator.inside(Locator.attr('data-work-row', 'ak000001'), Locator.attr('data-work-kind')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-work-row', 'ak000001'), Locator.attr('data-work-source')))
        .toExist()
        // The group header's fold is a labelled control with its count as a badge.
        .expect(Locator.attr('data-work-collapse', 'built'))
        .toHaveAttribute('aria-label', 'Fold Built, 2 rows')
        .expect(Locator.inside(Locator.attr('data-work-collapse', 'built'), Locator.attr('data-work-group-count', '2')))
        .toExist()
    }),
  )

  it.effect('scene: a row ends on one right-aligned column, its age or bare rank, and its id leads the title', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      // Owner and age sit in the rail (council round 20): the owed ask's You and its age in their fixed slots, not by its title.
      s.expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'ak000003'), Locator.attr('data-work-meta-owner')), Locator.attr('data-work-needs')))
        .toExist()
        .expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'ak000003'), Locator.attr('data-work-meta-age')), Locator.attr('data-work-age')))
        .toHaveText('waiting 2d')
        .expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'ak000003'), Locator.attr('data-work-row-chips')), Locator.attr('data-work-age')))
        .toBeAbsent()
        // Inside its own group a queued row draws no stage glyph, the header says it: its cell holds the drag grip alone.
        .expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'tm000003'), Locator.attr('data-work-status')), Locator.attr('aria-hidden')))
        .toHaveCount(1)
        .expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'tm000003'), Locator.attr('data-work-status')), Locator.attr('data-work-grip')))
        .toExist()
        .expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'tm000002'), Locator.attr('data-work-status')), Locator.attr('aria-hidden')))
        .toExist()
        // A queued row with no date ends on its bare rank in the age slot (council round 16), never among the chips.
        .expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'tm000003'), Locator.attr('data-work-row-chips')), Locator.attr('data-work-place')))
        .toBeAbsent()
        // Its rank counts its own project's plan: ak000002 shares the plan id from /dev/other and is not ahead of it.
        .expect(Locator.inside(Locator.inside(Locator.attr('data-work-row', 'tm000003'), Locator.attr('data-work-meta-age')), Locator.attr('data-work-place')))
        .toHaveText('#3')
        // Every row draws the same four rail slots (council round 20); a slot with nothing stays empty, never a dash or a tile.
        .expect(Locator.attr('data-work-meta-tag'))
        .toHaveCount(board.rows.length)
        .expect(Locator.attr('data-work-meta-source'))
        .toHaveCount(board.rows.length)
        .expect(Locator.attr('data-work-meta-owner'))
        .toHaveCount(board.rows.length)
        .expect(Locator.attr('data-work-meta-age'))
        .toHaveCount(board.rows.length)
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000003'), Locator.attr('data-work-meta-owner')))
        .toHaveText('')
        // Built's rows count in two plans: their age slot holds no rank (council round 19).
        .expect(Locator.inside(Locator.attr('data-work-group', 'built'), Locator.attr('data-work-place')))
        .toBeAbsent()
        // The id leads the title as a short mono key a person can cite (council round 20); the title's tip is the whole title.
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000002'), Locator.attr('data-work-row-id')))
        .toHaveText('tm000002')
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000002'), Locator.attr('data-work-text')))
        .toHaveAttribute('data-tip', 'Wrap long lines')
        .expect(Locator.inside(Locator.attr('data-work-row', 'tm000002'), Locator.attr('data-work-row-chips')))
        .toExist()
      // A trailing `(P1)` leaves the title and shows as a muted chip in the rail's tag slot, on the card and in the sheet.
      const tagged = row({ id: 'tg000001', text: 'The composer keeps its model (P1)', stage: 'queued' })
      const tags = yield* workScene()
      tags
        .resolve(workUrl.reading, { ...workUrl.defaults, item: tagged.key })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: [tagged] }, now }))
        .expect(Locator.inside(Locator.attr('data-work-row', 'tg000001'), Locator.attr('data-work-text')))
        .toHaveText('The composer keeps its model')
        .expect(
          Locator.inside(Locator.inside(Locator.attr('data-work-row', 'tg000001'), Locator.attr('data-work-meta-tag')), Locator.attr('data-work-tag', 'P1')),
        )
        .toHaveText('P1')
        .expect(Locator.attr('data-work-detail-title'))
        .toHaveText('The composer keeps its model')
        .expect(Locator.inside(Locator.attr('data-work-props'), Locator.attr('data-work-tag', 'P1')))
        .toExist()
      const ids = yield* opened()
      ids.expect(Locator.attr('data-work-row', 'tm000002')).toHaveText(/^\s*tm000002\s*In progress:\s*Wrap long lines/u)
      // An ask's chip is neutral, never its stage's tint (council round 19: a green chip beside You read as two states).
      const decided = row({
        id: 'ak000009',
        kind: 'ask',
        text: 'Decided ask',
        stage: 'landed',
        state: 'decided',
        workstream: { id: 'ws000002', title: 'Asks' },
        plan: null,
      })
      const asks = yield* workScene()
      asks
        .resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: [decided] }, now }))
        .expect(Locator.inside(Locator.attr('data-work-row', 'ak000009'), Locator.attr('data-work-kind')))
        .toHaveAttribute('class', new RegExp(`\\b${panelClasses.chip.split(' ').at(-1) ?? ''}\\b`, 'u'))
        .expect(Locator.inside(Locator.attr('data-work-row', 'ak000009'), Locator.attr('data-work-kind')))
        .toHaveAttribute(
          'class',
          new RegExp(
            `^(?!${panelClasses.chipSuccess
              .split(' ')
              .map(token => `(?=.*\\b${token}\\b)`)
              .join('')})`,
            'u',
          ),
        )
    }),
  )

  it.effect('scene: a group header’s menu folds the group or lists its stage alone, and a folded group says so', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-work-group-menu'))
        .toBeAbsent()
        .click(Locator.attr('data-work-group-more', 'built'))
        .expect(Locator.inside(Locator.attr('data-work-group-menu', 'built'), Locator.attr('data-work-menu-action', 'only')))
        .toHaveText('List Built only')
        // The menu is ui-kit's (a top-layer popover): a pick arrives as its Picked event.
        .childEmit(Menu, 'menu:work-group-more-built', MenuEvents.Picked({ value: 'fold' }))
        .expect(Locator.attr('data-work-group-menu'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-row', 'ak000003'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-folded', 'built'))
        .toHaveText('2 rows folded · Show')
        .click(Locator.attr('data-work-folded', 'built'))
        .expect(Locator.attr('data-work-row', 'ak000003'))
        .toExist()
        .click(Locator.attr('data-work-group-more', 'built'))
        .childEmit(Menu, 'menu:work-group-more-built', MenuEvents.Picked({ value: 'only' }))
        .expectHas(workUrl.save({ ...workUrl.defaults, stage: 'built' }))
        .resolve(workUrl.writing, undefined)
    }),
  )

  it.effect('scene: a row’s overflow copies its id and opens its thread, and offers the thread only when it has one', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-work-row-more', 'tm000003'))
        .expect(Locator.inside(Locator.attr('data-work-row-menu', 'tm000003'), Locator.attr('data-work-menu-action', 'open-thread')))
        .toBeAbsent()
        .click(Locator.attr('data-work-row-more', 'tm000002'))
        .expect(Locator.attr('data-work-row-menu', 'tm000003'))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-work-row-menu', 'tm000002'), Locator.attr('data-work-menu-action', 'open-thread')))
        .toExist()
        .childEmit(Menu, 'menu:work-row-more--dev-notrecode-tm000002', MenuEvents.Picked({ value: 'copy-id' }))
        .expectHas(CopyValue.make({ text: 'tm000002', what: 'id' }))
        .resolve(CopyValue, WorkMessage.Copied({ what: 'id', ok: true }))
        .expect(Locator.attr('data-work-row-menu'))
        .toBeAbsent()
        // The row itself never opened: the overflow is its own control.
        .expect(Locator.attr('data-work-detail'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: the sheet’s header copies a link to the item; a filter keeps the subtitle and drops a count the rows show', () =>
    Effect.gen(function* () {
      const heard: Array<string> = []
      const stop = toasts.subscribe(input => heard.push(input.message))
      const s = yield* opened()
      s.expect(Locator.attr('data-work-results'))
        .toBeAbsent()
        .click(Locator.attr('data-work-row', 'tm000002'))
        .resolve(workUrl.writing, undefined)
        .click(Locator.attr('data-work-action', 'copy-link'))
        .expectHas(CopyLink.make({}))
        .resolve(CopyLink, WorkMessage.Copied({ what: 'link', ok: true }))
        // A copy receipt rides the page's toast: it takes no layout space, so the rows never move down for it.
        .expect(Locator.attr('data-work-notice'))
        .toBeAbsent()
      assert.deepStrictEqual(heard, ['Copied the link.'])
      stop()
      const f = yield* opened({ kind: 'ask' })
      // Most of the panel's rows share Highlighting; the asks alone do not, and the subtitle stays.
      // Every match is drawn, so no `3 items` foot repeats what the rows and the header already say (council round 16).
      f.expect(Locator.text('Highlighting')).toExist().expect(Locator.attr('data-work-results')).toBeAbsent()
    }),
  )

  it.effect('scene: a card with no chip draws no chip row; Needs you is a switch and Refresh lives in the header’s `…`', () =>
    Effect.gen(function* () {
      const bare = row({ id: 'tm000009', text: 'Built and quiet', stage: 'built', state: 'built', plan: null })
      const s = yield* workScene()
      s.resolve(workUrl.reading, { ...workUrl.defaults, view: 'board' })
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: '' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board: { ...board, rows: [...rows, bare] }, now }))
      measured(s, 4)
      s.expect(Locator.inside(Locator.attr('data-work-card', 'tm000009'), Locator.attr('data-work-card-top')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000009'), Locator.attr('data-work-card-meta')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000002'), Locator.attr('data-work-card-meta')))
        .toExist()
      const f = yield* opened()
      f.click(Locator.attr('data-work-filters', '0'))
        .expect(Locator.inside(Locator.attr('data-work-filters-sheet', 'true'), Locator.attr('data-work-needs-filter')))
        .toHaveAttribute('role', 'switch')
        .expect(Locator.inside(Locator.attr('data-work-filters-sheet', 'true'), Locator.attr('data-work-needs-filter')))
        .toHaveAttribute('aria-checked', 'false')
        // The whole Needs you row is the switch's label, so a tap anywhere on it flips the switch.
        .expect(Locator.attr('data-work-needs-row'))
        .toHaveAttribute('for', 'work-needs')
        // Refresh is a verb, not a filter (council round 15): the sheet has none, the phone header's `…` holds it.
        .expect(Locator.inside(Locator.attr('data-work-filters-sheet', 'true'), Locator.text('Refresh')))
        .toBeAbsent()
        .click(Locator.attr('data-work-filters-done'))
        .expect(Locator.attr('data-work-header-menu'))
        .toBeAbsent()
        .click(Locator.attr('data-work-header-more'))
        .expect(Locator.attr('data-work-header-more'))
        .toHaveAttribute('aria-expanded', 'true')
        .childEmit(Menu, 'menu:work-header-more', MenuEvents.Picked({ value: 'refresh' }))
        .expectHas(LoadBoard.make({ window: '7d' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
        .expect(Locator.attr('data-work-header-menu'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: the sheet steps to the previous and next row without closing, as k and j do', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-work-row', 'tm000002'))
        .resolve(workUrl.writing, undefined)
        .click(Locator.attr('data-work-action', 'next'))
        .resolve(workUrl.writing, undefined)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-work-detail', 'tm000002'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-sheet', 'true'))
        .toExist()
        .click(Locator.attr('data-work-action', 'previous'))
        .resolve(workUrl.writing, undefined)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-work-detail', 'tm000002'))
        .toExist()
    }),
  )

  it.effect('scene: Filters opens a sheet with its controls and counts the filters set; its close button shuts it', () =>
    Effect.gen(function* () {
      const s = yield* opened({ kind: 'ask' })
      s.expect(Locator.attr('data-work-filters-count'))
        .toHaveText('1')
        .expect(Locator.attr('data-work-filters', '1'))
        .toHaveAttribute('aria-label', 'Filters, 1 set')
        .expect(Locator.attr('data-work-filters-layer'))
        .toBeAbsent()
        .click(Locator.attr('data-work-filters', '1'))
        .expect(Locator.inside(Locator.attr('data-work-filters-sheet', 'true'), Locator.attr('data-work-needs-filter')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-work-filters-sheet', 'true'), Locator.attr('data-work-sheet-handle')))
        .toExist()
        // A swipe starts from the handle, never from the controls, where it would swallow a press on a select's option.
        .expect(Locator.inside(Locator.attr('data-swipe-ignore'), Locator.attr('data-work-needs-filter')))
        .toExist()
        // The sheet holds filters only (council round 12): the view switch stays in the toolbar, no refresh in it.
        .expect(Locator.inside(Locator.attr('data-work-filters-sheet', 'true'), Locator.attr('data-work-view')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-work-filters-sheet', 'true'), Locator.attr('data-work-action', 'refresh')))
        .toBeAbsent()
        .expect(Locator.attr('data-work-view', 'list'))
        .toExist()
        .expect(Locator.attr('data-work-filters-sheet', 'false'))
        .toBeAbsent()
        .click(Locator.attr('data-work-filters-reset'))
        .expectHas(workUrl.save({ ...workUrl.defaults }))
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-filters-count'))
        .toBeAbsent()
        .click(Locator.attr('data-work-filters-done'))
        .expect(Locator.attr('data-work-filters-layer'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a card reads its quiet source with its owner at the corner, then the title, then chips without a bare Ask', () =>
    Effect.gen(function* () {
      const s = measured(yield* opened({ view: 'board' }), 4)
      // One anatomy on every card: the id line, the title, the chip row (council round 12).
      s.expect(Locator.attr('data-work-card-top'))
        .toHaveCount(board.rows.length)
        // The queued card's only chip was its rank, now on its meta line: it draws no chip row (council round 16).
        .expect(Locator.attr('data-work-card-meta'))
        .toHaveCount(board.rows.length - 1)
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000003'), Locator.attr('data-work-card-meta')))
        .toBeAbsent()
        // The id and the short source form one small muted line above the title (council round 20).
        .expect(
          Locator.inside(Locator.inside(Locator.attr('data-work-card', 'tm000002'), Locator.attr('data-work-card-top')), Locator.attr('data-work-card-id')),
        )
        .toHaveText('tm000002')
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000002'), Locator.attr('data-work-card-top')))
        .toHaveText(/^tm000002·Highlighting/u)
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000002'), Locator.attr('data-work-text')))
        .toHaveAttribute('data-tip', 'Wrap long lines')
        // The owner is a real identity tile, or nothing at all.
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000002'), Locator.attr('data-work-card-owner')))
        .toHaveAttribute('data-work-card-owner', 'Wrap lines')
        // A two-letter identity tile, the name in its tip and for screen readers (council round 18).
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000002'), Locator.attr('data-work-avatar')))
        .toHaveText('WL')
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000003'), Locator.attr('data-work-card-owner')))
        .toBeAbsent()
        // The owner sits on the meta line, at the card's top-right corner (council round 15).
        .expect(Locator.inside(Locator.attr('data-work-card-top'), Locator.attr('data-work-card-owner', 'Wrap lines')))
        .toExist()
        // A plain ask draws no `Ask` chip: its source and its id already say it (council round 15).
        .expect(Locator.inside(Locator.attr('data-work-card', 'ak000003'), Locator.attr('data-work-kind')))
        .toBeAbsent()
        // The source is quiet text on the meta line above the title, never a tinted chip.
        .expect(Locator.attr('data-work-card', 'tm000002'))
        .toHaveText(/Highlighting\s*WL\s*Wrap lines\s*Wrap long lines/u)
        // No rank on a card (council round 19): the lane's order carries it.
        .expect(Locator.inside(Locator.attr('data-work-board'), Locator.attr('data-work-place')))
        .toBeAbsent()
        // Counts are plain text with icons, never a boxed chip (council round 16).
        .expect(Locator.inside(Locator.attr('data-work-card', 'tm000002'), Locator.attr('data-work-threads')))
        // Atomic classes share tokens, so the check is that the chip's whole set is not there.
        .toHaveAttribute(
          'class',
          new RegExp(
            `^(?!${panelClasses.chip
              .split(' ')
              .map(token => `(?=.*\\b${token}\\b)`)
              .join('')})`,
            'u',
          ),
        )
    }),
  )

  it.effect('scene: Needs you narrows to the rows the person owes, and writes the preset to the panel URL', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-work-needs-filter'))
        .expectHas(workUrl.save({ ...workUrl.defaults, needs: 'yes' }))
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-row', 'ak000003'))
        .toExist()
        .expect(Locator.attr('data-work-row', 'ak000001'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-row', 'tm000003'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-needs-filter'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('scene: the board draws one column per stage, and the changelog view reads the window it names', () =>
    Effect.gen(function* () {
      const s = measured(yield* opened({ view: 'board' }), 4)
      s.expect(Locator.attr('data-work-column', 'built')).toHaveText(/Built\s*2.*Diff tree or flat list/u)
      // A lane says what it waits on in one muted line under its name, and still in its menu's tip (council round 14).
      s.expect(Locator.attr('data-work-lane-sub', 'built')).toHaveText('waits on the land')
      s.expect(Locator.attr('data-work-lane-menu-button', 'built')).toHaveAttribute('data-tip', 'waits on the land')
      // A phone's lane dot is a button that scrolls the board to its lane.
      s.expect(Locator.inside(Locator.attr('data-work-column', 'built'), Locator.attr('data-work-lane-dot', 'built'))).toHaveAttribute('aria-current', 'true')
      s.click(Locator.inside(Locator.attr('data-work-column', 'built'), Locator.attr('data-work-lane-dot', 'landed'))).resolve(HtmlCommand.ScrollIntoView, {
        found: true,
      })
      s.click(Locator.attr('data-work-lane-menu-button', 'built'))
        .expect(Locator.attr('data-work-lane-hint', 'built'))
        .toHaveText('waits on the land')
        .expect(Locator.attr('data-work-lane-action', 'only'))
        .toHaveText('List Built only')
        .childEmit(Menu, 'menu:work-lane-more-built', MenuEvents.Picked({ value: 'only' }))
        .expectHas(workUrl.save({ ...workUrl.defaults, view: 'list', stage: 'built' }))
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-lane-menu'))
        .toBeAbsent()
      const b = measured(yield* opened({ view: 'board' }), 4)
      // A lane with no row folds to a strip that keeps its count and its name, turned on its side.
      b.expect(Locator.attr('data-work-column', 'closed')).toHaveAttribute('data-work-column-empty', 'true')
      b.expect(Locator.attr('data-work-column', 'closed')).toHaveText(/0\s*Closed/u)
      b.expect(Locator.attr('data-work-column', 'closed')).toHaveAttribute('aria-label', 'Closed, 0 cards')
      b.expect(Locator.inside(Locator.attr('data-work-column', 'closed'), Locator.attr('data-work-cards'))).toBeAbsent()
      b.expect(Locator.attr('data-work-board-fade')).toExist()
      const heard: Array<string> = []
      const stop = toasts.subscribe(input => heard.push(input.message))
      const c = yield* opened({ view: 'changelog' })
      c.expectMount(WatchDays({}))
      // Off by default: numbered areas and sentence-case trailer lines, without revision titles.
      c.expect(Locator.attr('data-work-changelog-revs')).toHaveAttribute('data-work-changelog-revs', 'false')
      c.expect(Locator.attr('data-work-entry')).toBeAbsent()
      c.expect(Locator.attr('data-work-changelog')).toHaveText(/Editor: Highlighted lines stay lit/u)
      c.expect(Locator.attr('data-work-area', 'Editor')).toExist()
      c.expect(Locator.inside(Locator.attr('data-work-changelog'), Locator.text('notrecode'))).toBeAbsent()
      c.click(Locator.attr('data-work-revs'))
        .expectHas(workUrl.save({ ...workUrl.defaults, view: 'changelog', revs: 'yes' }))
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-revs'))
        .toHaveAttribute('aria-pressed', 'true')
      c.expect(Locator.attr('data-work-entry', 'aaaaaaaa1111'))
        .toHaveText(/highlighted lines stay lit/u)
        .click(Locator.attr('data-work-window', '30d'))
        .expectHas(LoadBoard.make({ window: '30d' }))
        .resolve(workUrl.writing, undefined)
        .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
        .click(Locator.attr('data-work-action', 'copy-changelog'))
        .expectHas(CopyValue.make({ text: WorkRows.changelogMarkdown(board, ''), what: 'changelog' }))
        .resolve(CopyValue, WorkMessage.Copied({ what: 'changelog', ok: true }))
        .expect(Locator.attr('data-work-notice'))
        .toBeAbsent()
      assert.deepStrictEqual(heard, ['Copied the changelog.'])
      stop()
    }),
  )

  // Owner 2026-12-12: over 90 days the changelog was hundreds of lines with no way to jump to a day or see a line's ids.
  it.effect('scene: the changelog has a day rail that jumps to a day, and a line opens its ids and landing time in place', () =>
    Effect.gen(function* () {
      const c = yield* opened({ view: 'changelog' })
      c.expectMount(WatchDays({}))
      const days = WorkRows.changelogDays(board.changelog, '')
      c.expect(Locator.attr('data-work-day-rail')).toExist()
      const newest = String(days[0]?.day ?? 0)
      c.expect(Locator.attr('data-work-day-mark', newest)).toHaveAttribute('aria-label', /· 1 change$/u)
      c.click(Locator.attr('data-work-day-mark', newest)).resolve(HtmlCommand.ScrollIntoView, { found: true })
      c.expect(Locator.attr('data-work-day-mark', newest)).toHaveAttribute('aria-current', 'true')
      c.expect(Locator.attr('data-work-line-details')).toBeAbsent()
      c.click(Locator.inside(Locator.attr('data-work-area', 'Editor'), Locator.attr('data-work-line-toggle')))
      c.expect(Locator.attr('data-work-line-details')).toHaveText(/feat\(editor\): highlight/u)
      c.expect(Locator.attr('data-work-copy', 'aaaaaaaa1111')).toHaveText('aaaaaaaa1111')
      c.expect(Locator.attr('data-work-copy', 'zxqwtlpkrmvn')).toExist()
      c.expect(Locator.attr('data-work-line-details')).toHaveText(/No work item linked/u)
      c.click(Locator.inside(Locator.attr('data-work-area', 'Editor'), Locator.attr('data-work-line-toggle')))
      c.expect(Locator.attr('data-work-line-details')).toBeAbsent()
    }),
  )

  it.effect('scene: the rail and Jump to day mark the day in view while the changelog scrolls', () =>
    Effect.gen(function* () {
      const c = yield* opened({ view: 'changelog' })
      const [newest, older] = WorkRows.changelogDays(board.changelog, '').map(day => String(day.day))
      c.expectMount(WatchDays({}))
      c.mounted(WatchDays, older ?? '')
      c.expect(Locator.attr('data-work-day-mark', older ?? '')).toHaveAttribute('aria-current', 'true')
      c.expect(Locator.attr('data-work-day-mark', newest ?? '')).toHaveAttribute('aria-current', false)
      c.click(Locator.attr('data-work-day-mark', newest ?? '')).resolve(HtmlCommand.ScrollIntoView, { found: true })
      c.expect(Locator.attr('data-work-day-mark', newest ?? '')).toHaveAttribute('aria-current', 'true')
    }),
  )

  it.effect('scene: a row opens its detail; the person closes a landed ask in their own words, then the board reads again', () =>
    Effect.gen(function* () {
      const heard: Array<string> = []
      const stop = toasts.subscribe(input => heard.push(input.message))
      const s = yield* opened()
      s.click(Locator.attr('data-work-row', 'ak000001'))
        .resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-fact', 'stage'))
        .toHaveText(/^Landed/u)
        .expect(Locator.attr('data-work-on-trunk', 'true'))
        .toHaveText('on trunk')
        // The ask's header keeps Copy id alone: Close and Decline are the footer's, never repeated as header icons.
        .expect(Locator.attr('data-work-action', 'close-ask'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-action', 'decline-ask'))
        .toBeAbsent()
        .click(Locator.attr('data-work-footer-action', 'close-ask'))
        .type(Locator.attr('data-work-words'), 'Works in Finder now')
        .click(Locator.attr('data-work-action', 'confirm-resolve'))
        .expectHas(ResolveAsk.make({ root: '/dev/notrecode', id: 'ak000001', state: 'closed-by-owner', words: 'Works in Finder now' }))
        .resolve(ResolveAsk, WorkMessage.Resolved({ id: 'ak000001', state: 'closed-by-owner' }))
        .expectHas(LoadBoard.make({ window: '7d' }))
        .resolve(LoadBoard, WorkMessage.Loaded({ board, now }))
        .expect(Locator.attr('data-work-notice'))
        .toBeAbsent()
      assert.deepStrictEqual(heard, ['Closed the ask.'])
      stop()
    }),
  )

  it.effect('scene: a thread in the detail opens in a new tab, as a palette row would', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-work-row', 'tm000002'))
        .resolve(workUrl.writing, undefined)
        .click(Locator.attr('data-work-thread', 't-1'))
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't-1', newTab: true } }))
    }),
  )

  it.effect('scene: opened from a thread card, the panel shows that thread and the pressed row', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, WorkMessage.Opened({ thread: 't-2', item: '/dev/other:ak000002', project: '', instance: '' }))
      s.resolve(workUrl.writing, undefined)
        .expect(Locator.attr('data-work-thread-filter', 't-2'))
        .toHaveText(/Diff tree/u)
        .expect(Locator.attr('data-work-row', 'tm000001'))
        .toBeAbsent()
        .expect(Locator.attr('data-work-detail', 'ak000002'))
        .toExist()
    }),
  )

  it.effect('scene: two Workstreams panels keep their own filters, in the URL and on screen (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* opened()
      const two = yield* opened()
      one.click(Locator.attr('data-work-needs-filter')).resolve(workUrl.writing, undefined)
      one.expect(Locator.attr('data-work-row', 'tm000003')).toBeAbsent()
      two.expect(Locator.attr('data-work-row', 'tm000003')).toExist()
      two.expect(Locator.attr('data-work-needs-filter')).toHaveAttribute('aria-pressed', 'false')
      const search = '?p.workstream.p1.needs=yes&p.workstream.p2.view=board'
      // Each instance's ids are its own: a label, an aria-controls and the Filters sheet never point into the other panel.
      const left = yield* opened({ kind: 'ask' }, WorkMessage.Opened({ thread: '', item: '', project: '', instance: 'p1' }))
      const right = yield* opened({ kind: 'ask' }, WorkMessage.Opened({ thread: '', item: '', project: '', instance: 'p2' }))
      left.expect(Locator.attr('id', 'work-panel-p1')).toExist()
      right.expect(Locator.attr('id', 'work-panel-p2')).toExist()
      const failed = yield* workScene()
      failed
        .resolve(workUrl.reading, workUrl.defaults)
        .resolve(ReadOpening, WorkMessage.Opened({ thread: '', item: '', project: '', instance: 'p3' }))
        .resolve(LoadBoard, WorkMessage.Failed({ message: 'jj could not read the repository' }))
        .expect(Locator.attr('id', 'work-error-p3'))
        .toExist()
      left.click(Locator.attr('data-work-filters', '1'))
      left.expect(Locator.attr('id', 'work-filters-p1')).toExist()
      left.expect(Locator.attr('data-work-filters', '1')).toHaveAttribute('aria-controls', 'work-filters-p1')
      left.expect(Locator.attr('id', 'work-needs-p1')).toExist()
      left.expect(Locator.attr('aria-labelledby', 'work-filters-title-p1')).toExist()
      right.expect(Locator.attr('data-work-filters-layer')).toBeAbsent()
      right.expect(Locator.attr('data-work-filters', '1')).toHaveAttribute('aria-controls', 'work-filters-p2')
      left.click(Locator.attr('data-work-filters-done'))
      left.click(Locator.attr('data-work-row', 'ak000001')).resolve(workUrl.writing, undefined)
      left.expect(Locator.attr('id', 'work-detail-p1')).toExist()
      left.click(Locator.attr('data-work-footer-action', 'close-ask'))
      left.expect(Locator.attr('id', 'work-words-p1')).toExist()
      right.expect(Locator.attr('data-work-detail')).toBeAbsent()
      assert.deepStrictEqual(workUrl.decode({ instance: 'p1', search }), { ...workUrl.defaults, needs: 'yes' })
      assert.deepStrictEqual(workUrl.decode({ instance: 'p2', search }), { ...workUrl.defaults, view: 'board' })
    }),
  )
})
