// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { type ListedThread, type RowFacts, SidebarRows } from '../src/rows.ts'
import { pullRequestsFoot, sidebarPanel, usageFoot } from '../src/ui-metadata.ts'
import SidebarIsland, { LoadSidebar, PlaceThread, Sidebar, SidebarMessage, SidebarNoDeps, sidebarUrl } from '../src/ui/sidebar.ts'

/** t3code's sidebar: two-line rows, a search and filter row, Snoozed and Settled folds at the foot. */

const now = Date.UTC(2026, 11, 31, 12, 0, 0)
const hour = 3_600_000

const thread = (id: string, title: string, ago: number, project: string | null = '/work/ledger'): ListedThread => ({
  id,
  title,
  project,
  updatedAt: now - ago,
})

const facts = (thread: string, over: Partial<RowFacts> = {}): RowFacts => ({
  thread,
  unread: false,
  state: 'idle',
  done: false,
  snoozedUntil: null,
  settled: false,
  host: '',
  model: 'gpt-5',
  ...over,
})

const threads = [
  thread('t-recent', 'Check the tests', 1 * hour),
  thread('t-marked', 'Ship the export', 6 * hour),
  thread('t-old', 'Make boot logs beautiful', 3 * hour, '/work/linux'),
  thread('t-snoozed', 'Later work', 2 * hour),
  thread('t-settled', 'Quiet one', 5 * hour),
  thread('t-working', 'Fix the rounding', 4 * hour),
]
const allFacts = [
  facts('t-recent', {}),
  facts('t-marked', { done: true }),
  facts('t-old', { host: 'build-box', unread: true }),
  facts('t-snoozed', { snoozedUntil: now + hour }),
  facts('t-settled', { settled: true }),
  facts('t-working', { state: 'working' }),
]

const row = (id: string) => Locator.attr('data-sidebar-row', id)

const opened = Effect.gen(function* () {
  const s = yield* HtmlScene.make(SidebarNoDeps, {})

  return s
    .resolve(sidebarUrl.reading, sidebarUrl.defaults)
    .expectExact(LoadSidebar.make({}))
    .resolve(LoadSidebar, SidebarMessage.Loaded({ threads, facts: allFacts, now }))
})

describe('the NOTREt3 sidebar', () => {
  it('is one panel kind drawn by its own island', () => {
    assert.deepInclude(sidebarPanel, { _tag: 'PanelKind', id: 'notret3-sidebar.threads', multiple: false })
    assert.strictEqual(sidebarPanel.source.module, '@notrecode/notret3-sidebar/ui/sidebar')
    assert.strictEqual(SidebarIsland.component, Sidebar)
  })

  it('adds Pull requests and Usage to the wide sidebar foot, each opening its page, as t3code’s icon foot', () => {
    assert.deepInclude(pullRequestsFoot, { _tag: 'SlotItem', slot: 'shell.rail-foot', id: 'pull-requests', icon: 'pullRequest' })
    assert.deepStrictEqual(pullRequestsFoot.source.input, { kind: 'pull-requests' })
    assert.deepInclude(usageFoot, { _tag: 'SlotItem', slot: 'shell.rail-foot', id: 'usage', icon: 'chart' })
    assert.deepStrictEqual(usageFoot.source.input, { kind: 'usage' })
    assert.isTrue(pullRequestsFoot.rank < usageFoot.rank)
  })

  it('places each thread: a snoozed one folds away, a done one and a quiet one settle under Settled with their age', () => {
    const rows = SidebarRows.of({ threads, facts: allFacts, now })
    assert.deepStrictEqual(
      rows.map(row => [row.id, row.shelf, row.status.label]),
      [
        ['t-recent', 'list', '1h'],
        ['t-snoozed', 'snoozed', '2h'],
        ['t-old', 'list', '3h'],
        ['t-working', 'list', 'Working'],
        ['t-settled', 'settled', '5h'],
        ['t-marked', 'settled', '6h'],
      ],
    )
    assert.strictEqual(rows.find(row => row.id === 't-old')?.project, 'linux')
    assert.strictEqual(rows.find(row => row.id === 't-recent')?.host, 'This machine')
  })

  it.effect('scene: two-line rows with project and status, the title, and where it runs', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(row('t-marked'))
        .toBeAbsent()
        .expect(Locator.inside(row('t-old'), Locator.attr('data-sidebar-project', '')))
        .toHaveText('linux')
        .expect(Locator.inside(row('t-old'), Locator.attr('data-sidebar-meta', '')))
        .toHaveText('build-box')
        // The model is the provider's small mark, named by its label, as t3code's row ends.
        .expect(Locator.inside(row('t-old'), Locator.attr('data-sidebar-model', 'gpt-5')))
        .toExist()
        .expect(row('t-snoozed'))
        .toBeAbsent()
        .expect(Locator.attr('data-sidebar-fold', 'snoozed'))
        .toHaveText('Snoozed1')
        .expect(Locator.attr('data-sidebar-fold', 'settled'))
        .toHaveText('Settled2')
    }),
  )

  it.effect('scene: search narrows the rows, the filter keeps those that want a look, a fold opens its rows', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.type(Locator.attr('data-sidebar-search', ''), 'rounding')
        .expectExact(sidebarUrl.save({ q: 'rounding' }))
        .resolve(sidebarUrl.writing, undefined)
        .expect(row('t-working'))
        .toExist()
        .expect(row('t-recent'))
        .toBeAbsent()
        .type(Locator.attr('data-sidebar-search', ''), '')
        .expectExact(sidebarUrl.save({ q: '' }))
        .resolve(sidebarUrl.writing, undefined)
        .click(Locator.attr('data-sidebar-filter', ''))
        .expect(row('t-recent'))
        .toBeAbsent()
        .expect(row('t-old'))
        .toExist()
        .expect(row('t-working'))
        .toExist()
        .click(Locator.attr('data-sidebar-fold', 'snoozed'))
        .expect(Locator.inside(Locator.attr('data-sidebar-folded', 'snoozed'), row('t-snoozed')))
        .toExist()
    }),
  )

  it.effect('scene: a row opens its thread and the new-thread button starts one', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(row('t-old'))
      s.emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't-old' } }))
      s.click(Locator.attr('data-sidebar-new', ''))
      s.emitted(IslandEvents.RunCommand({ command: 'thread.new', input: {} }))
    }),
  )

  it.effect('scene: the phone foot opens Settings, Pull requests and Usage, as t3code’s icon foot under the folds', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.inside(Locator.attr('data-sidebar-phone-foot', ''), Locator.attr('data-sidebar-settings', ''))).toExist()
      s.click(Locator.attr('data-sidebar-settings', ''))
      s.emitted(IslandEvents.RunCommand({ command: 'settings.open', input: {} }))
      s.click(Locator.attr('data-sidebar-pull-requests', ''))
      s.emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'pull-requests' } }))
      s.click(Locator.attr('data-sidebar-usage', ''))
      s.emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'usage' } }))
    }),
  )

  it.effect('scene: the phone head’s sidebar toggle, above Search as in t3code’s drawer, goes back to the page it covers', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.inside(Locator.attr('data-sidebar-phone-head', ''), Locator.attr('data-sidebar-close', ''))).toExist()
      s.click(Locator.attr('data-sidebar-close', ''))
      s.emitted(IslandEvents.RunCommand({ command: 'history.back', input: {} }))
    }),
  )

  it('sorts a dragged thread by its orderAt, and places a drop halfway between its new neighbours', () => {
    const dragged = SidebarRows.of({ threads, facts: allFacts.map(fact => (fact.thread === 't-working' ? { ...fact, orderAt: now } : fact)), now })
    assert.deepStrictEqual(
      dragged.filter(row => row.shelf === 'list').map(row => row.id),
      ['t-working', 't-recent', 't-old'],
    )
    const rows = SidebarRows.of({ threads, facts: allFacts, now }).filter(row => row.shelf === 'list')
    const [recent, old, working] = rows
    assert.ok(recent !== undefined && old !== undefined && working !== undefined)
    assert.strictEqual(SidebarRows.rankBetween({ order: [old, recent, working], dragged: 't-recent' }), (old.rank + working.rank) / 2)
    assert.strictEqual(SidebarRows.rankBetween({ order: [working, recent, old], dragged: 't-working' }), recent.rank + 1)
    assert.strictEqual(SidebarRows.rankBetween({ order: [old, working, recent], dragged: 't-recent' }), working.rank - 1)
    assert.strictEqual(SidebarRows.rankBetween({ order: [recent], dragged: 't-recent' }), null)
  })

  it.effect('scene: a row dropped on the top half of another lands in front of it and writes its place', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.drop(Locator.attr('data-sidebar-item', 't-recent'), { data: { 'application/x-notrecode-sidebar-thread': 't-working' }, y: 5, height: 48 })
        .expectExact(PlaceThread.make({ thread: 't-working', orderAt: now - hour + 1 }))
        .expect(Locator.attr('data-sidebar-item', 't-recent'))
        .toHaveAttribute('data-drop-edge', false)
        .resolve(PlaceThread, SidebarMessage.Changed())
        .expectExact(LoadSidebar.make({}))
        .resolve(LoadSidebar, SidebarMessage.Loaded({ threads, facts: allFacts, now }))
    }),
  )

  it.effect('scene: a drop where the row already is writes nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.drop(Locator.attr('data-sidebar-item', 't-old'), { data: { 'application/x-notrecode-sidebar-thread': 't-recent' }, y: 5, height: 48 }).expectNone()
    }),
  )

  it.effect('scene: Alt+ArrowUp moves a row up, and on a phone Arrange shows 44 px Move buttons', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.keydown(row('t-old'), 'ArrowUp', { alt: true })
        .expectExact(PlaceThread.make({ thread: 't-old', orderAt: now - hour + 1 }))
        .resolve(PlaceThread, SidebarMessage.Changed())
        .expectExact(LoadSidebar.make({}))
        .resolve(LoadSidebar, SidebarMessage.Loaded({ threads, facts: allFacts, now }))
        .expect(Locator.attr('data-sidebar-move', 'down'))
        .toBeAbsent()
        // t3code's search row holds only the filter and New thread: Arrange sits in the phone's icon foot.
        .expect(Locator.inside(Locator.attr('data-sidebar-phone-foot', ''), Locator.attr('data-sidebar-arrange', '')))
        .toExist()
        .click(Locator.attr('data-sidebar-arrange', ''))
        .expect(Locator.inside(Locator.attr('data-sidebar-item', 't-recent'), Locator.attr('data-sidebar-move', 'up')))
        .toBeDisabled()
        .click(Locator.inside(Locator.attr('data-sidebar-item', 't-recent'), Locator.attr('data-sidebar-move', 'down')))
        .expectExact(PlaceThread.make({ thread: 't-recent', orderAt: now - 3.5 * hour }))
        .resolve(PlaceThread, SidebarMessage.Changed())
        .expectExact(LoadSidebar.make({}))
        .resolve(LoadSidebar, SidebarMessage.Loaded({ threads, facts: allFacts, now }))
    }),
  )
})
