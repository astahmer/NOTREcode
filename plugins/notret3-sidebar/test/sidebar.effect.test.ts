// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { type ListedThread, type RowFacts, SidebarRows } from '../src/rows.ts'
import { sidebarPanel } from '../src/ui-metadata.ts'
import SidebarIsland, { LoadSidebar, Sidebar, SidebarMessage, SidebarNoDeps } from '../src/ui/sidebar.ts'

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
  thread('t-done', 'Check the tests', 1 * hour),
  thread('t-old', 'Make boot logs beautiful', 3 * hour, '/work/linux'),
  thread('t-snoozed', 'Later work', 2 * hour),
  thread('t-settled', 'Quiet one', 5 * hour),
  thread('t-working', 'Fix the rounding', 4 * hour),
]
const allFacts = [
  facts('t-done', { done: true, settled: true }),
  facts('t-old', { host: 'build-box', unread: true }),
  facts('t-snoozed', { snoozedUntil: now + hour }),
  facts('t-settled', { settled: true }),
  facts('t-working', { state: 'working' }),
]

const row = (id: string) => Locator.attr('data-sidebar-row', id)

const opened = Effect.gen(function* () {
  const s = yield* HtmlScene.make(SidebarNoDeps, {})

  return s.expectExact(LoadSidebar.make({})).resolve(LoadSidebar, SidebarMessage.Loaded({ threads, facts: allFacts, now }))
})

describe('the NOTREt3 sidebar', () => {
  it('is one panel kind drawn by its own island', () => {
    assert.deepInclude(sidebarPanel, { _tag: 'PanelKind', id: 'notret3-sidebar.threads', multiple: false })
    assert.strictEqual(sidebarPanel.source.module, '@notrecode/notret3-sidebar/ui/sidebar')
    assert.strictEqual(SidebarIsland.component, Sidebar)
  })

  it('places each thread: a snoozed one and a quiet settled one fold away, a done one stays with its Done', () => {
    const rows = SidebarRows.of({ threads, facts: allFacts, now })
    assert.deepStrictEqual(
      rows.map(row => [row.id, row.shelf, row.status.label]),
      [
        ['t-done', 'list', 'Done'],
        ['t-snoozed', 'snoozed', '2h'],
        ['t-old', 'list', '3h'],
        ['t-working', 'list', 'Working'],
        ['t-settled', 'settled', '5h'],
      ],
    )
    assert.strictEqual(rows.find(row => row.id === 't-old')?.project, 'linux')
    assert.strictEqual(rows.find(row => row.id === 't-done')?.host, 'This machine')
  })

  it.effect('scene: two-line rows with project and status, the title, and where it runs', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.inside(row('t-done'), Locator.attr('data-sidebar-status', 'Done')))
        .toHaveText('Done')
        .expect(Locator.inside(row('t-old'), Locator.attr('data-sidebar-project', '')))
        .toHaveText('linux')
        .expect(Locator.inside(row('t-old'), Locator.attr('data-sidebar-meta', '')))
        .toHaveText('build-boxgpt-5')
        .expect(row('t-snoozed'))
        .toBeAbsent()
        .expect(Locator.attr('data-sidebar-fold', 'snoozed'))
        .toHaveText('Snoozed1')
        .expect(Locator.attr('data-sidebar-fold', 'settled'))
        .toHaveText('Settled1')
    }),
  )

  it.effect('scene: search narrows the rows, the filter keeps those that want a look, a fold opens its rows', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.type(Locator.attr('data-sidebar-search', ''), 'rounding')
        .expect(row('t-working'))
        .toExist()
        .expect(row('t-done'))
        .toBeAbsent()
        .type(Locator.attr('data-sidebar-search', ''), '')
        .click(Locator.attr('data-sidebar-filter', ''))
        .expect(row('t-done'))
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
})
