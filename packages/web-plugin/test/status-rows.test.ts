// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { describe, it } from '@effect/vitest'
import type { StatusItem, StatusRow } from '@notrecode/runtime-contracts/status-items'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect } from 'effect'
import { IslandEvents } from '../src/island.ts'
import { StatusRowsMessage, statusRowsComponent } from '../src/status-rows.ts'

/** The list behind the status bar's "N at work": threads by name, a press opens one (owner, 2026-12-26). */

const item = {
  _tag: 'StatusItem',
  plugin: 'runs',
  id: 'here',
  title: 'Running here',
  query: { operation: 'runs.statusLines', field: 'lines' },
  label: ['{working} at work'],
  rows: { operation: 'threads.atWork', more: 'All runs' },
  command: { command: 'page.panel.open', input: { kind: 'runs' } },
} satisfies StatusItem

const now = 1_796_490_000_000

const row = (id: string, title: string, over: Partial<StatusRow> = {}): StatusRow => ({
  id,
  title,
  detail: 'Using Read',
  at: null,
  since: now - 120_000,
  state: 'working',
  model: 'claude-code/opus',
  account: 'Work',
  depth: 0,
  parent: '',
  command: { command: 'page.thread.open', input: { threadId: id, title } },
  ...over,
})

const rows = {
  groups: [
    {
      id: 'working',
      title: 'Working',
      folded: false,
      rows: [row('t-1', 'Land the line'), row('t-2', 'Check the phone', { depth: 1, parent: 'Land the line' })],
    },
    { id: 'loose', title: 'Not in a thread', folded: true, rows: [row('run-1', 'Backup', { command: null })] },
  ],
}

const opened = Effect.map(HtmlScene.make(statusRowsComponent(item), {}), s =>
  s
    .subscription('answers', StatusRowsMessage.Answered({ text: '2 at work' }))
    .childEmit(Popover, 'status-rows', PopoverEvents.RequestedOpen({ triggerId: 'status-item-runs-here', reason: 'trigger-press' }))
    .expect(Locator.attr('data-status-rows', 'runs.here'))
    .toHaveAttribute('aria-busy', 'true'),
)

describe('a status item that lists rows', () => {
  it.effect('opens on a press, says it reads, then names each thread; a press on one opens it and closes the list', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.subscription('rows', StatusRowsMessage.Listed({ rows, now }))
        .expect(Locator.attr('data-status-row'))
        .toHaveCount(2)
        .expect(Locator.attr('data-status-row', 't-1'))
        .toHaveAttribute('data-tip', `Land the line · Using Read · Since ${TextKit.clock({ at: now - 120_000, now })} · Work`)
        .expect(Locator.attr('data-status-totals'))
        .toHaveText('')
        .expect(Locator.attr('data-status-row', 't-2'))
        .toHaveAttribute('data-depth', '1')
        .expect(Locator.attr('data-status-fold', 'working'))
        .toBeAbsent()
        .click(Locator.attr('data-status-row', 't-2'))
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't-2', title: 'Check the phone' } }))
        .expect(Locator.attr('data-status-rows'))
        .toBeAbsent()
    }),
  )

  it.effect('keeps what runs outside a thread folded in one line until it is pressed', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.subscription('rows', StatusRowsMessage.Listed({ rows, now }))
        .expect(Locator.attr('data-status-row', 'run-1'))
        .toBeAbsent()
        .click(Locator.attr('data-status-fold', 'loose'))
        .expect(Locator.attr('data-status-row', 'run-1'))
        .toExist()
    }),
  )

  it.effect('counts the groups of a long list and folds each from its heading, so what is below the fold is known and near', () =>
    Effect.gen(function* () {
      const many = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => row(`${prefix}-${String(index)}`, 'A thread'))
      const groups = [
        { id: 'asks', title: 'Needs you', folded: false, rows: many('a', 1) },
        { id: 'working', title: 'Working', folded: false, rows: many('w', 6) },
        { id: 'waiting', title: 'Waiting', folded: false, rows: many('p', 4) },
        { id: 'loose', title: 'Not in a thread', folded: true, rows: many('l', 2) },
      ]
      const s = yield* opened
      s.subscription('rows', StatusRowsMessage.Listed({ rows: { groups }, now }))
        .expect(Locator.attr('data-status-totals'))
        .toHaveText('6 working · 4 waiting')
        .click(Locator.attr('data-status-fold', 'working'))
        .expect(Locator.attr('data-status-row', 'w-0'))
        .toBeAbsent()
        .expect(Locator.attr('data-status-row', 'p-0'))
        .toExist()
    }),
  )

  it.effect('says when the list could not be read and still leads to every run; a later failed read keeps the rows', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.subscription('rows', StatusRowsMessage.Listed({ rows: null, now }))
        .expect(Locator.attr('role', 'status'))
        .toHaveText('This list could not be read. Open All runs instead.')
        .subscription('rows', StatusRowsMessage.Listed({ rows, now }))
        .subscription('rows', StatusRowsMessage.Listed({ rows: null, now }))
        .expect(Locator.attr('data-status-row'))
        .toHaveCount(2)
        .click(Locator.attr('data-status-more'))
        .emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'runs' } }))
    }),
  )
})
