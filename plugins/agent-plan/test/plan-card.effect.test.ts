// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { PlanView } from '@notrecode/agent-plan/contracts'

type PlanStep = PlanView['steps'][number]
import { LoadCard, PlanCardMessage as Message, PlanCardNoDeps } from '@notrecode/agent-plan/ui/plan-card'
import { Effect } from 'effect'

/**
 * The plan card in the transcript (`timeline.card:todos.write`), the island itself: the steps of the thread's plan as
 * flat rows — a status glyph, the title, how long it took — the step in flight in the foreground, and a plan longer than
 * six steps folded to a six-row window that one button opens.
 *
 * dshfiles' `PlanCard` + `StepTrail` (`@dshfiles/agent-plan` 0.1.0, MIT) draw this card inside their `ToolCard`; here the
 * timeline's own tool row keeps the tool's name and the card draws DSH's header line above the rows. The rendering model
 * is pinned in `plugins/agent-plan/test/plan-card-rows.test.ts`; this file proves the island draws it.
 */

const step = (content: string, status: PlanStep['status'], elapsedMs: number | null = null): PlanStep => ({
  content,
  status,
  startedAt: status === 'pending' ? null : 1_000,
  completedAt: status === 'completed' ? 5_000 : null,
  elapsedMs,
})

const planOf = (steps: ReadonlyArray<PlanStep>): PlanView => {
  const completed = steps.filter(each => each.status === 'completed').length
  const active = steps.findIndex(each => each.status === 'in_progress')
  return {
    threadId: 't-1',
    writes: 2,
    updatedAt: 5_000,
    label: active < 0 ? `${String(completed)} of ${String(steps.length)} done` : `Step ${String(active + 1)} of ${String(steps.length)}`,
    total: steps.length,
    completed,
    current: active < 0 ? null : active + 1,
    done: steps.length > 0 && completed === steps.length,
    steps,
  }
}

const plan = planOf([step('Read the bug', 'completed', 2_000), step('Fix it', 'in_progress', 120_000), step('Prove it', 'pending')])
const long = planOf(
  Array.from({ length: 9 }, (_, index) => step(`Step ${String(index + 1)}`, index < 6 ? 'completed' : index === 6 ? 'in_progress' : 'pending', 1_000)),
)

const card = Locator.attr('data-agent-plan', 'card')
const rows = Locator.attr('data-status')
const titles = Locator.attr('data-step')

const loaded = (answer: typeof Message.Type) =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(PlanCardNoDeps, {})

    return scene.resolve(LoadCard, answer)
  })

describe('the plan card in the transcript', () => {
  it.effect('reads the plan at mount and draws a row per step: its glyph state, its title and its duration', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(PlanCardNoDeps, {})
      scene.expectHas(LoadCard.make())
      scene.resolve(LoadCard, Message.Loaded({ plan, snapshot: false }))
      scene.expect(card).toExist()
      assert.deepStrictEqual(
        Locator.all(scene.root, rows).map(row => row.attrs?.['data-status']),
        ['completed', 'in_progress', 'pending'],
      )
      scene.expect(Locator.attr('aria-label', 'Plan steps')).toHaveText(/Read the bug.*Fix it.*Prove it/su)
      // One header row: the plan, the step in flight and its title, the count on the right (owner round 3).
      scene.expect(Locator.attr('data-plan-header')).toHaveText(/Plan · Step 2 of 3 · Fix it/su)
      scene.expect(Locator.attr('data-plan-count')).toHaveText('1/3')
      // DSH's reading: the done step's time, the running step's time so far, nothing for a step that never started.
      assert.deepStrictEqual(
        Locator.all(scene.root, Locator.attr('data-duration')).map(row => Locator.textOf(row)),
        ['2s', '2m 00s'],
      )
      // The step in flight is the only highlighted row, and a screen reader hears its seat.
      scene.expect(Locator.attr('data-current')).toHaveAttribute('aria-current', 'step')
      scene.expect(Locator.attr('aria-label', 'Step 2: Fix it, in progress')).toExist()
    }),
  )

  it.effect('folds a plan longer than six steps around the step in flight, and opens every row on one press', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ plan: long, snapshot: false }))
      const titlesNow = () => Locator.all(scene.root, titles).map(row => Locator.textOf(row))
      assert.deepStrictEqual(
        titlesNow(),
        ['Step 4', 'Step 5', 'Step 6', 'Step 7', 'Step 8', 'Step 9'],
        'six rows, keeping step 7 (the one in flight) inside the window',
      )
      const fold = Locator.attr('data-agent-plan-action', 'fold')
      scene.expect(fold).toHaveText('Show all 9 steps')
      scene.click(fold).expectHas(LoadCard.make())
      scene.resolve(LoadCard, Message.Loaded({ plan: long, snapshot: false }))
      assert.deepStrictEqual(titlesNow(), ['Step 1', 'Step 2', 'Step 3', 'Step 4', 'Step 5', 'Step 6', 'Step 7', 'Step 8', 'Step 9'])
      scene.expect(fold).toHaveText('Show fewer steps')
    }),
  )

  it.effect('draws nothing for a thread without a plan', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ plan: planOf([]), snapshot: false }))
      scene.expect(card).toBeAbsent()
      scene.expect(Locator.attr('data-agent-plan', 'empty')).toExist()
    }),
  )

  it.effect('a failed read is a retry that says why, and the rows come back once it answers', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Failed({ message: 'The plan could not be read (connection lost). Press to retry.' }))
      const retry = Locator.attr('data-agent-plan-action', 'retry')
      scene.expect(retry).toHaveAttribute('data-tip', 'The plan could not be read (connection lost). Press to retry.')
      scene.click(retry).expectHas(LoadCard.make())
      scene.resolve(LoadCard, Message.Loaded({ plan, snapshot: false }))
      scene.expect(retry).toBeAbsent()
      scene.expect(card).toExist()
    }),
  )
})
