// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { BandFolds } from '@notrecode/web-plugin/band-folds'
import { stackBanner, stackCard } from '@notrecode/web-plugin/stack-card'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { Effect } from 'effect'
import { goalRowItem } from '../src/ui-metadata.ts'
import goalRowIsland, { EditGoal, GoalRow, GoalRowMessage, GoalRowNoDeps, ReadGoalHistory, StartGoalRow, StopGoal, ToggleGoal } from '../src/ui/goal-row.ts'

/**
 * DSH's Ongoing Goal row in the stack above the composer (owner rounds 6 and 10, r10-img6), the goals plugin's slot item:
 * it follows the thread's goal (`goals.watch`), edits the objective in place (`goals.update`), stops it through the page
 * dialog (`goals.block`) and pauses or resumes it; a cut objective reads whole on hover, a tap or a keyboard's focus.
 * Folded like every row of the stack, it unfolds into the whole objective, its round and its last progress.
 */

type Fields = Extract<typeof GoalRowMessage.Type, { readonly _tag: 'Answered' }>['goal']

const goal = (seed: Partial<Fields> = {}): Fields => ({
  id: 'g1',
  objective: 'Ship the queue',
  phase: 'active',
  rounds: 2,
  maxRounds: 5,
  reason: null,
  verdict: null,
  ...seed,
})

const row = Locator.attr('data-goal-row')
const part = (name: string) => Locator.attr('data-goal-part', name)
const action = (name: string) => Locator.attr('data-goal-action', name)
const watched = Subscription.keyOf('goal', 't1')

const started = Effect.gen(function* () {
  const s = yield* HtmlScene.make(GoalRowNoDeps, {})

  s.expectHas(StartGoalRow.make()).resolve(StartGoalRow, GoalRowMessage.Started({ threadId: 't1', panel: 'p1', open: false }))
  return s
})

const withGoal = (seed: Partial<Fields> = {}) =>
  Effect.gen(function* () {
    const s = yield* started

    s.subscription(watched, GoalRowMessage.Watched({ goal: goal(seed) }))
    return s
  })

describe('the Ongoing Goal row of the composer stack', () => {
  it.effect('its slot item sits in the dock between the subagents and the reminders, and the module is the provided component', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(goalRowItem, {
        _tag: 'SlotItem',
        plugin: 'goals',
        slot: 'thread.composer.dock',
        id: 'goals.row',
        rank: 200,
        title: 'Goal',
        source: { _tag: 'Island', module: '@notrecode/goals/ui/goal-row' },
      })
      assert.strictEqual(goalRowIsland.component, GoalRow)
      assert.strictEqual(goalRowIsland.events, IslandEvents)
    }),
  )

  it.effect('draws nothing until the thread has a goal, and watches that thread only once it knows it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(GoalRowNoDeps, {})
      assert.deepStrictEqual([...s.subscriptions], [])
      s.resolve(StartGoalRow, GoalRowMessage.Started({ threadId: 't1', panel: 'p1', open: false }))
      assert.deepStrictEqual([...s.subscriptions], [watched])
      s.expect(row).toHaveAttribute('hidden')
      s.subscription(watched, GoalRowMessage.Watched({ goal: null }))
      s.expect(action('edit')).toBeAbsent()
    }),
  )

  it.effect('shows the objective on one line, readable in full without editing: focusable, its tip the whole text while cut', () =>
    Effect.gen(function* () {
      const s = yield* withGoal()
      s.expect(row).toHaveText(/Ongoing Goal.*Ship the queue.*2\/5/u)
      s.expect(part('objective')).toHaveAttribute('tabindex', '0')
      s.expect(part('objective')).toHaveAttribute('data-tip', 'Ship the queue')
      s.expect(part('objective')).toHaveAttribute('data-tip-when', 'cut')
    }),
  )

  it.effect(
    'keeps the shared banner frame, marks its phase with the status dot, and expands into rows with a clamped objective, its round and its last judge verdict',
    () =>
      Effect.gen(function* () {
        const long =
          'Ship the unified composer banner stack: Working, Goal, Automations and Since you left share one border, radius, padding and row geometry, modelled on the Automations banner'
        const s = yield* withGoal({
          phase: 'paused',
          rounds: 4,
          objective: long,
          verdict: { status: 'unmet', residual: 'judge: tests still failing in the queue', receiptId: null, flaky: [], at: 1_000 },
        })
        const rowClass = s.get(row)?.attrs?.['class'] ?? ''
        assert.include(rowClass, stackCard)
        assert.include(rowClass, stackBanner.card)
        s.expect(Locator.attr('data-goal-dot', '')).toHaveAttribute('class', statusDot.warning)
        s.click(action('fold')).expectHas(ReadGoalHistory.make({ id: 'g1' }))
        s.resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: null, evidence: null }))
        s.expect(part('whole')).toHaveText(long)
        s.expect(part('whole')).toHaveAttribute('data-clamped', '')
        s.expect(part('more')).toHaveText('more')
        s.expect(part('rounds')).toHaveText('4/5')
        s.expect(part('round')).toBeAbsent()
        s.expect(part('judge')).toHaveText(/Judge.*tests still failing in the queue.*unmet/u)
        const judgeText = Locator.textOf(s.get(part('judge'))) ?? ''
        assert.notInclude(judgeText, 'judge:', 'the judge prefix is stripped')
        s.expect(part('judge')).toHaveAttribute('class', stackBanner.row)
        s.expect(part('actions')).toExist()
        s.expect(action('edit')).toExist()
        s.expect(action('stop')).toExist()
        s.expect(action('resume')).toExist()
        s.click(part('more'))
        s.expect(part('more')).toHaveText('less')
        s.expect(part('whole')).toHaveAttribute('data-clamped', false)
      }),
  )

  it.effect('edits the objective in place with goals.update, and Escape keeps it', () =>
    Effect.gen(function* () {
      const s = yield* withGoal()
      s.click(action('fold'))
        .expectHas(ReadGoalHistory.make({ id: 'g1' }))
        .resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: null, evidence: null }))
      s.click(action('edit'))
      s.expect(part('field')).toHaveValue('Ship the queue')
      s.keydown(part('field'), 'Escape')
      s.expect(part('field')).toBeAbsent()
      s.click(action('edit'))
        .type(part('field'), 'Ship the queue and the stack')
        .keydown(part('field'), 'Enter')
        .expectHas(EditGoal.make({ id: 'g1', objective: 'Ship the queue and the stack' }))
        .resolve(EditGoal, GoalRowMessage.Answered({ goal: goal({ objective: 'Ship the queue and the stack' }) }))
      s.expect(part('objective')).toHaveText('Ship the queue and the stack')
    }),
  )

  it.effect('the trash stops the goal only through the page dialog; a no keeps it', () =>
    Effect.gen(function* () {
      const s = yield* withGoal()
      s.click(action('fold'))
        .expectHas(ReadGoalHistory.make({ id: 'g1' }))
        .resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: null, evidence: null }))
      s.click(action('stop')).expectHas(StopGoal.make({ id: 'g1', objective: 'Ship the queue' }))
      s.resolve(StopGoal, GoalRowMessage.KeptGoal())
      s.expect(action('stop')).toBeDisabled(false)
      s.click(action('stop')).resolve(
        StopGoal,
        GoalRowMessage.Answered({ goal: goal({ phase: 'blocked', reason: { code: 'person', message: 'Stopped by the person from the thread.' } }) }),
      )
      s.expect(row).toHaveAttribute('data-phase', 'blocked')
      s.expect(part('objective')).toHaveAttribute('data-tip', 'Ship the queue — person: Stopped by the person from the thread.')
      s.expect(action('stop')).toBeAbsent()
      // The Goals panel is gone: a person resumes a stopped goal from its row.
      s.click(action('resume'))
        .expectHas(ToggleGoal.make({ id: 'g1', pause: false }))
        .resolve(ToggleGoal, GoalRowMessage.Answered({ goal: goal() }))
      s.expect(row).toHaveAttribute('data-phase', 'active')
    }),
  )

  // Owner 2026-12-22: the row is mounted again after every turn, and it used to open back up seconds after they folded it.
  it.effect('a goal the person folded is still folded when the row mounts again', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      const place = { panel: 'p1', thread: 't1', band: 'goal' }
      const s = yield* withGoal()
      s.expect(action('fold')).toHaveAttribute('aria-expanded', 'false')
      s.click(action('fold')).expectHas(ReadGoalHistory.make({ id: 'g1' }))
      s.resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: null, evidence: null }))
      s.expect(action('fold')).toHaveAttribute('aria-expanded', 'true')
      assert.isTrue(BandFolds.kept(place), 'the fold is kept for this panel and thread')
      // Mounted again, the row starts from the kept fold rather than the slot's default.
      const again = yield* HtmlScene.make(GoalRowNoDeps, {})
      again.expectHas(StartGoalRow.make()).resolve(StartGoalRow, GoalRowMessage.Started({ threadId: 't1', panel: 'p1', open: BandFolds.kept(place) ?? false }))
      again.subscription(watched, GoalRowMessage.Watched({ goal: goal() }))
      again.expectHas(ReadGoalHistory.make({ id: 'g1' })).resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: null, evidence: null }))
      again.expect(action('fold')).toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect('unfolds into the whole objective, its round and its last progress, read again while it stays open', () =>
    Effect.gen(function* () {
      const s = yield* withGoal()
      s.expect(action('fold')).toHaveAttribute('aria-expanded', 'false')
      s.expect(part('body')).toBeAbsent()
      s.click(action('fold')).expectHas(ReadGoalHistory.make({ id: 'g1' }))
      s.resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: { kind: 'round', detail: 'Round 2 started', age: '3m' }, evidence: null }))
      s.expect(action('fold')).toHaveAttribute('aria-expanded', 'true')
      s.expect(part('whole')).toHaveText('Ship the queue')
      s.expect(part('rounds')).toHaveText('2/5')
      s.expect(part('last')).toHaveText('Round 2 started · 3m')
      s.subscription(watched, GoalRowMessage.Watched({ goal: goal({ rounds: 3 }) }))
      s.expectHas(ReadGoalHistory.make({ id: 'g1' })).resolve(
        ReadGoalHistory,
        GoalRowMessage.ReadHistory({ last: { kind: 'round', detail: 'Round 3 started', age: 'now' }, evidence: null }),
      )
      s.expect(part('rounds')).toHaveText('3/5')
      s.expect(part('last')).toHaveText('Round 3 started · now')
      s.click(action('fold'))
      s.expect(part('body')).toBeAbsent()
    }),
  )

  it.effect('an open stopped goal says why once: as its last progress, with its age', () =>
    Effect.gen(function* () {
      const s = yield* withGoal({ phase: 'paused', reason: { code: 'cancelled', message: 'turn t9 was cancelled' } })
      s.click(action('fold')).expectHas(ReadGoalHistory.make({ id: 'g1' }))
      s.resolve(
        ReadGoalHistory,
        GoalRowMessage.ReadHistory({ last: { kind: 'paused', detail: 'cancelled: turn t9 was cancelled', age: '1m' }, evidence: null }),
      )
      s.expect(part('last')).toHaveText('turn t9 was cancelled · 1m')
      s.expect(part('stopped')).toBeAbsent()
    }),
  )

  it.effect('a goal paused by a person says who paused it and when in one row', () =>
    Effect.gen(function* () {
      const s = yield* withGoal({ phase: 'paused', reason: { code: 'user', message: 'paused by web-dev' } })
      s.click(action('fold')).expectHas(ReadGoalHistory.make({ id: 'g1' }))
      s.resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: { kind: 'paused', detail: 'paused', age: 'now' }, evidence: null }))
      s.expect(part('last')).toHaveText('paused by web-dev · now')
      s.expect(part('stopped')).toBeAbsent()
    }),
  )

  it.effect('a run id in what it says is cut to the eight characters a chip shows', () =>
    Effect.gen(function* () {
      const full = 'a23a92d1-deb2-484d-bd8c-d94f741e51d3'
      const s = yield* withGoal({ phase: 'paused', reason: { code: 'cancelled', message: `turn ${full} was cancelled` } })
      s.click(action('fold')).expectHas(ReadGoalHistory.make({ id: 'g1' }))
      s.resolve(
        ReadGoalHistory,
        GoalRowMessage.ReadHistory({ last: { kind: 'paused', detail: `cancelled: turn ${full} was cancelled`, age: '2m' }, evidence: null }),
      )
      s.expect(part('last')).toHaveText('turn a23a92d1 was cancelled · 2m')
      s.expect(part('stopped')).toBeAbsent()
    }),
  )

  it.effect('a paused goal resumes; an active one pauses; a failure keeps the goal and says why', () =>
    Effect.gen(function* () {
      const s = yield* withGoal({ phase: 'paused', rounds: 4 })
      s.expect(row).toHaveText(/Goal paused.*4\/5/u)
      s.click(action('fold'))
        .expectHas(ReadGoalHistory.make({ id: 'g1' }))
        .resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: null, evidence: null }))
      s.click(action('resume')).expectHas(ToggleGoal.make({ id: 'g1', pause: false }))
      s.expect(action('resume')).toBeDisabled()
      s.resolve(ToggleGoal, GoalRowMessage.Answered({ goal: goal({ phase: 'active', rounds: 4 }) }))
      s.click(action('pause')).expectHas(ToggleGoal.make({ id: 'g1', pause: true }))
      s.resolve(ToggleGoal, GoalRowMessage.Failed({ message: 'The kernel is gone.' }))
      s.expect(action('pause')).toBeDisabled(false)
      s.expect(part('error')).toHaveText('The kernel is gone.')
      // A complete goal has nothing to press.
      s.subscription(watched, GoalRowMessage.Watched({ goal: goal({ phase: 'complete', rounds: 5 }) }))
        .expectHas(ReadGoalHistory.make({ id: 'g1' }))
        .resolve(ReadGoalHistory, GoalRowMessage.ReadHistory({ last: null, evidence: null }))
      s.expect(row).toHaveText(/Goal done.*5\/5/u)
      s.expect(action('edit')).toBeAbsent()
      s.expect(action('pause')).toBeAbsent()
    }),
  )
})
