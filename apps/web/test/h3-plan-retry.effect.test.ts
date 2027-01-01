// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { LoadPlan, PlanStepMessage, PlanStepNoDeps } from '@notrecode/agent-plan/ui/plan'
import type { PlanView } from '@notrecode/agent-plan/contracts'
import { Effect } from 'effect'

/**
 * What the pinned plan chip's retry does, in the two shapes a failed read leaves it: a thread with no plan yet, where a
 * retry is the only thing to press, and a thread whose plan was read once and failed to refresh, where the plan stays and
 * the retry is a second control beside it. A retry always reads the plan again — it never toggles the list the failure
 * did not open (plans/17 h3-13).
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

const pinned = Locator.attr('data-agent-plan', 'pinned')
// The chip is the one button of the pinned step that expands the list; the retry beside it never does, so a failed
// refresh that keeps the plan leaves two buttons here.
const chip = Locator.inside(pinned, Locator.attr('aria-expanded'))
const retry = Locator.attr('data-agent-plan-action', 'retry')

describe('the pinned plan step retry', () => {
  it.effect('a second failed read still leaves a retry that reads again', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(PlanStepNoDeps, {})
      scene
        .resolve(LoadPlan, PlanStepMessage.Failed({ message: 'The plan could not be read (connection lost). Press to retry.' }))
        .click(retry)
        .expectHas(LoadPlan.make())
      // The retry opened nothing, so a second failure is still a retry, not a press that closes an empty list.
      scene
        .resolve(LoadPlan, PlanStepMessage.Failed({ message: 'again' }))
        .click(retry)
        .expectHas(LoadPlan.make())
        .resolve(LoadPlan, PlanStepMessage.Loaded({ plan }))
    }),
  )

  it.effect('a failed refresh keeps the plan and shows a retry', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(PlanStepNoDeps, {})
      scene
        .resolve(LoadPlan, PlanStepMessage.Loaded({ plan }))
        .click(chip)
        .expectHas(LoadPlan.make())
        .resolve(LoadPlan, PlanStepMessage.Failed({ message: 'refused' }))
        .expect(chip)
        .toHaveText('Step 2 of 3 · Fix the bug · 12s')
        .expect(retry)
        // The plan read once is still worth showing, and the retry says why it may be out of date.
        .toHaveAttribute('data-tip', 'refused')
    }),
  )
})
