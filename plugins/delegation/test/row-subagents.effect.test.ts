import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { TurnChild } from '../src/contracts.ts'
import { rowSubagentsItem } from '../src/ui-metadata.ts'
import { RecallRowSubagents, RowSubagentsMessage, RowSubagentsNoDeps } from '../src/ui/row-subagents.ts'

/**
 * A working thread's running subagents under its opened row in the thread list (owner 2026-12-11, dshfiles' list),
 * newest first; a delegation opens its thread, a CLI subagent its parent.
 */

const base = { finishedAt: null, result: null, detail: null, current: null, steps: [], retryBlockedBy: null, task: 'task', parent: null, depth: 0 } as const
const child = (id: string, over: Partial<TurnChild>): TurnChild => ({
  ...base,
  source: 'notrecode',
  id,
  name: id,
  state: 'running',
  model: null,
  startedAt: 1_000,
  stateSince: over.startedAt ?? 1_000,
  threadId: `child-${id}`,
  callId: null,
  ...over,
})

const rows: ReadonlyArray<TurnChild> = [
  child('done-a', { state: 'finished', startedAt: 100, model: 'anthropic/claude-opus-5-5' }),
  child('apples', { startedAt: 200, model: 'deepseek/deepseek-v4.1-flash' }),
  child('cli-map', { source: 'cli', name: 'Map the plugin', startedAt: 300, threadId: null, callId: 'cli-map', model: 'haiku' }),
  child('pears', { startedAt: 400 }),
  child('crashed', { state: 'failed', startedAt: 500 }),
]

const loaded = (input: { readonly working: boolean; readonly rows: ReadonlyArray<TurnChild>; readonly now?: number }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(RowSubagentsNoDeps, {})
    s.expectHas(RecallRowSubagents.make()).resolve(
      RecallRowSubagents,
      RowSubagentsMessage.Loaded({ threadId: 'parent', working: input.working, rows: input.rows, now: input.now ?? 0 }),
    )
    // Its first answer tells the list which threads it draws, so the list stops drawing them itself.
    s.emitted(
      IslandEvents.RowsDrawn({
        ids: input.rows.flatMap(row => (row.state === 'running' && row.threadId !== null && row.waitingOn === undefined ? [row.threadId] : [])),
      }),
    )

    return s
  })

const row = (id: string) => Locator.attr('data-row-subagent', id)

describe('the running subagents under a thread row', () => {
  it.effect('fills the thread list row slot from its own island module', () =>
    Effect.sync(() => {
      assert.strictEqual(rowSubagentsItem.slot, 'thread.row.children')
      assert.deepStrictEqual(rowSubagentsItem.source, { _tag: 'Island', module: '@notrecode/delegation/ui/row-subagents' })
    }),
  )

  // Owner 2026-12-17: the row's running preview paged itself ("Show 1 more", "Show all 4 running") beside the list's own
  // pager. It is the head of the opened list now: every running child, newest first, and nothing settled, no pager.
  it.effect('draws every running child, newest first, no settled one and no pager of its own', () =>
    Effect.gen(function* () {
      const running = Array.from({ length: 5 }, (_, index) => child(`run-${String(index + 1)}`, { startedAt: (index + 1) * 100 }))
      const s = yield* loaded({ working: true, rows: [...rows, ...running] })
      s.expect(Locator.attr('data-row-subagents', '8')).toHaveText(/run-5.*pears.*run-4.*Map the plugin.*run-3.*apples.*run-2.*run-1/su)
      s.expect(row('done-a')).toBeAbsent()
      s.expect(row('crashed')).toBeAbsent()
      s.expect(Locator.inside(row('cli-map'), Locator.text('haiku'))).toExist()
      s.expect(Locator.attr('data-row-subagents-toggle')).toBeAbsent()
      assert.includeMembers([...s.subscriptions], [Subscription.keyOf('subagents', 'parent'), 'tick'], 'it follows the page’s one watch while a child runs')
    }),
  )

  // Owner 2026-12-17: pointing at a subagent line showed the parent thread's card. Owner 2026-12-23: then a dark tooltip,
  // where every other row shows the hover card. The line asks the list for that card, by pointer and by keyboard.
  it.effect("pointing at a line asks for the list's card with the subagent's own task, step, model and account", () =>
    Effect.gen(function* () {
      const mapping = child('cli-map', {
        source: 'cli',
        name: 'Map the plugin',
        task: 'Map every route',
        current: 'Run rg route',
        model: 'haiku',
        account: 'Claude Alex',
      })
      const s = yield* loaded({ working: true, rows: [mapping] })
      const said = {
        id: 'child-cli-map',
        thread: 'child-cli-map',
        title: 'Map the plugin',
        task: 'Map every route',
        doing: 'Run rg route',
        waitsFor: '',
        model: 'haiku',
        account: 'Claude Alex',
        startedAt: 1_000,
        since: 1_000,
      }
      s.expect(row('cli-map')).toHaveAttribute('data-tip', false)
      s.expect(row('cli-map')).toHaveAttribute('id', 'select-child-cli-map')
      s.fire(Locator.attr('data-row-hover', 'child-cli-map'), 'mouseenter').emitted(IslandEvents.RowHovered({ phase: 'on', row: said }))
      const answer = (rows: ReadonlyArray<TurnChild>) =>
        s.subscription(Subscription.keyOf('subagents', 'parent'), RowSubagentsMessage.Loaded({ threadId: 'parent', working: true, rows, now: 1 }))
      answer([mapping])
      answer([{ ...mapping, current: 'Read routes.ts' }])
      s.emitted(IslandEvents.RowHovered({ phase: 'changed', row: { ...said, doing: 'Read routes.ts' } }))
      s.fire(Locator.attr('data-row-hover', 'child-cli-map'), 'mouseleave').emitted(
        IslandEvents.RowHovered({ phase: 'off', row: { ...said, doing: 'Read routes.ts' } }),
      )
      s.focus(row('cli-map')).emitted(IslandEvents.RowHovered({ phase: 'on', row: { ...said, doing: 'Read routes.ts' } }))
      // The line ends under the pointer: its card closes with it.
      answer([])
      s.emitted(IslandEvents.RowsDrawn({ ids: [] }), IslandEvents.RowHovered({ phase: 'off', row: { ...said, doing: 'Read routes.ts' } }))
    }),
  )

  it.effect("a right click or a long press asks for the list's row menu; work with no thread has none", () =>
    Effect.gen(function* () {
      const s = yield* loaded({ working: true, rows })
      s.fire(Locator.attr('data-row-hover', 'child-apples'), 'contextmenu', { x: 12, y: 34 }).emitted(
        IslandEvents.RowMenuAsked({ id: 'child-apples', x: 12, y: 34 }),
      )
      s.expect(Locator.attr('data-row-hover', 'child-apples')).toHaveAttribute('data-press-menu', '')
      s.expect(Locator.attr('data-row-hover', 'cli-map')).toHaveAttribute('data-press-menu', false)
    }),
  )

  it.effect('a delegation opens its own thread; a CLI subagent too old to name its turn opens the parent thread', () =>
    Effect.gen(function* () {
      const s = yield* loaded({ working: true, rows })
      s.click(row('apples')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-apples' } }))
      s.click(row('cli-map')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'parent' } }))
    }),
  )

  // Owner 2026-12-14: a CLI subagent opens as any other thread, the one it is mirrored into, never a panel of its own.
  it.effect('a CLI subagent with a thread of its own opens that thread in a tab', () =>
    Effect.gen(function* () {
      const s = yield* loaded({ working: true, rows: [child('cli-map', { source: 'cli', threadId: 'sub-map', callId: 'cli-map', turnRunId: 'turn-1' })] })
      s.click(row('cli-map')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'sub-map' } }))
    }),
  )

  // Owner 2026-12-13: "claude-code/claude-opus-5-5" read as a path, and the row said nothing of how long it ran. Owner
  // 2026-12-18: the design's compact child row gives its age in minutes, as the thread rows do, not a per-second count.
  it.effect('names the model without its runtime prefix, and gives each subagent its age as a thread row does', () =>
    Effect.gen(function* () {
      const s = yield* loaded({
        working: true,
        rows: [
          child('long', { model: 'claude-code/claude-opus-5-5', startedAt: 0 }),
          child('fresh', { startedAt: 100_000 }),
          // Owner 2026-12-24: its tenth turn is seconds old, and the row gave the age of its first.
          child('again', { startedAt: 0, stateSince: 100_000 }),
        ],
        now: 125_000,
      })
      s.expect(Locator.inside(row('long'), Locator.attr('data-part', 'model'))).toHaveText('claude-opus-5-5')
      s.expect(Locator.inside(row('long'), Locator.attr('data-part', 'age'))).toHaveText('2m')
      s.expect(Locator.inside(row('fresh'), Locator.attr('data-part', 'age'))).toHaveText('now')
      s.expect(Locator.inside(row('again'), Locator.attr('data-part', 'age'))).toHaveText('now')
    }),
  )

  // Owner 2026-12-23: a child parked on a wake read as finished, or as working. Its thread is the list's to place, among
  // its parent's waiting ones; only work with no thread of its own stays a line here, and says what it waits for.
  it.effect('a parked child is left to the list; one with no thread stays a line and reads as waiting', () =>
    Effect.gen(function* () {
      const parked = { waitingOn: '2 runs to finish' }
      const s = yield* loaded({ working: true, rows: [child('parked', parked), child('call', { ...parked, threadId: null }), child('busy', {})] })
      s.expect(row('parked')).toBeAbsent()
      s.expect(row('call')).toHaveAttribute('data-state', 'waiting')
      s.expect(Locator.inside(row('call'), Locator.attr('data-part', 'wait'))).toHaveText('Waiting · 2 runs to finish')
      s.expect(row('busy')).toHaveAttribute('data-state', 'running')
      s.expect(Locator.inside(row('busy'), Locator.attr('data-part', 'wait'))).toBeAbsent()
    }),
  )

  it.effect('tells the list the threads it draws again only when they change', () =>
    Effect.gen(function* () {
      const s = yield* loaded({ working: true, rows: [child('a', {})] })
      const answer = (rows: ReadonlyArray<TurnChild>) =>
        s.subscription(Subscription.keyOf('subagents', 'parent'), RowSubagentsMessage.Loaded({ threadId: 'parent', working: true, rows, now: 1 }))
      answer([child('a', { current: 'Run rg' })])
      answer([child('a', {}), child('b', {})])
      s.emitted(IslandEvents.RowsDrawn({ ids: ['child-a', 'child-b'] }))
      answer([child('b', {})])
      s.emitted(IslandEvents.RowsDrawn({ ids: ['child-b'] }))
    }),
  )

  it.effect('an idle row draws nothing and watches nothing', () =>
    Effect.gen(function* () {
      const s = yield* loaded({ working: false, rows: [] })
      s.expect(Locator.attr('data-row-subagents', '0')).toHaveAttribute('hidden', '')
      assert.lengthOf([...s.subscriptions], 0)
    }),
  )

  it.effect('a rowKey param suffixes the ids it writes and sends, keeping the thread id plain', () =>
    Effect.gen(function* () {
      const line = child('apples', {})
      assert.strictEqual(RecallRowSubagents.recall({ threadId: 'parent', working: true, now: 1, rowKey: 'lead' }).rowKey, 'lead')
      const s = yield* HtmlScene.make(RowSubagentsNoDeps, {})
      s.expectHas(RecallRowSubagents.make()).resolve(
        RecallRowSubagents,
        RowSubagentsMessage.Loaded({ threadId: 'parent', working: true, rows: [line], now: 1, rowKey: 'lead' }),
      )
      s.emitted(IslandEvents.RowsDrawn({ ids: ['child-apples'] }))
      const suffixed = 'child-apples@lead'
      s.expect(Locator.attr('data-row-subagent', 'apples')).toHaveAttribute('id', `select-${suffixed}`)
      s.expect(Locator.attr('data-row-hover', suffixed)).toHaveAttribute('id', `row-${suffixed}`)
      s.expect(Locator.attr('id', `select-${suffixed}`)).toExist()
      s.fire(Locator.attr('data-row-hover', suffixed), 'mouseenter').emitted(
        IslandEvents.RowHovered({
          phase: 'on',
          row: {
            id: suffixed,
            thread: 'child-apples',
            title: 'apples',
            task: 'task',
            doing: '',
            waitsFor: '',
            model: '',
            account: '',
            startedAt: 1_000,
            since: 1_000,
          },
        }),
      )
      s.fire(Locator.attr('data-row-hover', suffixed), 'contextmenu', { x: 12, y: 34 }).emitted(IslandEvents.RowMenuAsked({ id: suffixed, x: 12, y: 34 }))
      s.fire(Locator.attr('data-row-hover', suffixed), 'mouseleave').emitted(
        IslandEvents.RowHovered({
          phase: 'off',
          row: {
            id: suffixed,
            thread: 'child-apples',
            title: 'apples',
            task: 'task',
            doing: '',
            waitsFor: '',
            model: '',
            account: '',
            startedAt: 1_000,
            since: 1_000,
          },
        }),
      )
    }),
  )
})
