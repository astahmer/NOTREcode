// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { LoadPlan, PlanStepMessage, PlanStepNoDeps } from '@notrecode/agent-plan/ui/plan'
import type { PlanView } from '@notrecode/agent-plan/contracts'
import { Effect } from 'effect'

/**
 * The plan's pinned step in the thread header, as an Effect UI island (`@notrecode/agent-plan/ui/plan`, contributed by the
 * plugin's `ui-metadata.ts`): it reads this thread's plan once at mount and again on each open, names the step in flight
 * with how long it has run, and opens every step with its glyph and its time. A failed read is a retry control, never a
 * dead pill, and a thread with no plan draws nothing at all.
 *
 * Each case has its own scene, as two threads in two header slots do (writing plugins, rule 7).
 */

/** One plan as `todos.get` answers it, in flight: the state the chip is for. */
const plan: PlanView = {
  threadId: 't-1',
  writes: 3,
  updatedAt: 1_767_225_600_000,
  label: 'Step 2 of 3',
  total: 3,
  completed: 1,
  current: 2,
  done: false,
  steps: [
    { content: 'Read the bug', status: 'completed', startedAt: 1_000, completedAt: 5_000, elapsedMs: 4_000 },
    { content: 'Fix the bug', status: 'in_progress', startedAt: 5_000, completedAt: null, elapsedMs: 12_000 },
    { content: 'Prove it', status: 'pending', startedAt: null, completedAt: null, elapsedMs: null },
  ],
}

/** A thread with no plan yet: the chip has nothing to pin and draws nothing. */
const noPlan: PlanView = { ...plan, writes: 0, label: 'No plan', total: 0, completed: 0, current: null, steps: [] }

/** Every step done: the chip goes away once its list is closed, because the plan is over. */
const finished: PlanView = {
  ...plan,
  label: '3 of 3 done',
  completed: 3,
  current: null,
  done: true,
  steps: plan.steps.map(step => ({ ...step, status: 'completed' as const, completedAt: 9_000, elapsedMs: 4_000 })),
}

const pinned = Locator.attr('data-agent-plan', 'pinned')
const chip = Locator.inside(pinned, Locator.tag('button'))
const list = Locator.attr('aria-label', 'Plan steps')
const retry = Locator.attr('data-agent-plan-action', 'retry')

/** The chip as it comes up, with the answer its `init` read gets, so each case drives only what it is about. */
const opened = (answered: typeof PlanStepMessage.Type = PlanStepMessage.Loaded({ plan })) =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(PlanStepNoDeps, {})

    return scene.resolve(LoadPlan, answered)
  })

describe('the pinned plan step', () => {
  it.effect('reads the plan once at mount and names the step in flight with how long it has run', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(PlanStepNoDeps, {})
      scene.expectHas(LoadPlan.make())
      scene.resolve(LoadPlan, PlanStepMessage.Loaded({ plan }))
      scene.expect(chip).toHaveText('Step 2 of 3 · Fix the bug · 12s')
      scene.expect(chip).toHaveAttribute('aria-expanded', 'false')
      // The whole label, for a person who cannot see the truncated pill.
      scene.expect(chip).toHaveAttribute('aria-label', 'Plan: Step 2 of 3 · Fix the bug · 12s')
    }),
  )

  it.effect('opening lists every step in order with its glyph and its time, and opening again re-reads the plan', () =>
    Effect.gen(function* () {
      const scene = yield* opened()
      scene.expect(list).toBeAbsent()
      scene.click(chip).expectHas(LoadPlan.make())
      scene.resolve(LoadPlan, PlanStepMessage.Loaded({ plan }))
      scene.expect(chip).toHaveAttribute('aria-expanded', 'true')
      const rows = Locator.all(scene.root, Locator.attr('data-status'))
      assert.deepStrictEqual(
        rows.map(row => row.attrs?.['data-status']),
        ['completed', 'in_progress', 'pending'],
      )
      // A step that started carries its duration; a pending one has none, so it says nothing rather than "0s".
      assert.deepStrictEqual(
        Locator.all(scene.root, Locator.attr('data-elapsed')).map(elapsed => Locator.textOf(elapsed)),
        ['4s', '12s'],
      )
      // The current step is the one seat marked, so a person finds it without reading every duration.
      scene.expect(Locator.attr('data-current')).toHaveText(/Fix the bug/u)
      scene.expect(list).toHaveText(/Read the bug.*Fix the bug.*Prove it/su)
      // Closing it again is one press and asks the kernel nothing; the next open reads the plan the turn moved.
      scene.click(chip).expect(list).toBeAbsent()
      scene.click(chip).expectHas(LoadPlan.make())
      scene.resolve(LoadPlan, PlanStepMessage.Loaded({ plan: { ...plan, label: 'Step 3 of 3', current: 3 } }))
      scene.expect(list).toHaveText(/Prove it/u)
      scene.expect(chip).toHaveText(/^Step 3 of 3/u)
    }),
  )

  it.effect('a thread with no plan draws nothing, and a finished plan goes away with its list', () =>
    Effect.gen(function* () {
      const empty = yield* opened(PlanStepMessage.Loaded({ plan: noPlan }))
      empty.expect(pinned).toBeAbsent()
      empty.expect(list).toBeAbsent()
      const done = yield* opened(PlanStepMessage.Loaded({ plan: finished }))
      done.expect(pinned).toBeAbsent()
      done.expect(Locator.attr('data-agent-plan', 'empty')).toExist()
    }),
  )

  it.effect('a failed read is a retry that says why, and a retry re-reads the plan', () =>
    Effect.gen(function* () {
      const scene = yield* opened(PlanStepMessage.Failed({ message: 'The plan could not be read (connection lost). Click to retry.' }))
      scene.expect(retry).toHaveText('Plan unavailable — retry')
      scene.expect(retry).toHaveAttribute('data-tip', 'The plan could not be read (connection lost). Click to retry.')
      scene.click(retry).expectHas(LoadPlan.make())
      scene.resolve(LoadPlan, PlanStepMessage.Loaded({ plan }))
      scene.expect(retry).toBeAbsent()
      scene.expect(chip).toHaveText('Step 2 of 3 · Fix the bug · 12s')
    }),
  )

  it.effect('two chips keep their own open list, so one moves without the other (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* opened()
      const two = yield* opened()
      one.click(chip).resolve(LoadPlan, PlanStepMessage.Loaded({ plan }))
      one.expect(list).toExist()
      two.expect(list).toBeAbsent()
      two.expect(chip).toHaveAttribute('aria-expanded', 'false')
      one.expect(chip).toHaveAttribute('aria-expanded', 'true')
    }),
  )
})
