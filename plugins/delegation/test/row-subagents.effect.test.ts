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

  // Owner 2026-12-17: pointing at a subagent line showed the parent thread's card.
  it.effect("pointing at a line names the subagent's own task, current step, model and account", () =>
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
      s.expect(row('cli-map')).toHaveAttribute('data-tip', 'Map the plugin\nMap every route\nRun rg route\nhaiku · Claude Alex')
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
        rows: [child('long', { model: 'claude-code/claude-opus-5-5', startedAt: 0 }), child('fresh', { startedAt: 100_000 })],
        now: 125_000,
      })
      s.expect(Locator.inside(row('long'), Locator.attr('data-part', 'model'))).toHaveText('claude-opus-5-5')
      s.expect(Locator.inside(row('long'), Locator.attr('data-part', 'age'))).toHaveText('2m')
      s.expect(Locator.inside(row('fresh'), Locator.attr('data-part', 'age'))).toHaveText('now')
    }),
  )

  it.effect('an idle row draws nothing and watches nothing', () =>
    Effect.gen(function* () {
      const s = yield* loaded({ working: false, rows: [] })
      s.expect(Locator.attr('data-row-subagents', '0')).toHaveAttribute('hidden', '')
      assert.lengthOf([...s.subscriptions], 0)
    }),
  )
})
