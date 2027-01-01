// @vitest-environment happy-dom
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { PlanView } from '@notrecode/agent-plan/contracts'
import { Load, Message, PlanProgressNoDeps } from '@notrecode/agent-plan/ui/plan-progress'
import { Effect } from 'effect'

/**
 * DSH's plan progress at the start of the thread's top bar (owner round 5, r5-img6), agent-plan's `thread.header.lead`
 * island: "1/3 done ⌄" while the plan runs, "3 done" once it is over, and the steps when it opens. It reads `todos.get`
 * at mount and on each open; a thread with no plan draws nothing, and a failed read is a retry that says why.
 */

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

const finished: PlanView = {
  ...plan,
  label: '3 of 3 done',
  completed: 3,
  current: null,
  done: true,
  steps: plan.steps.map(step => ({ ...step, status: 'completed' as const })),
}

const chip = Locator.attr('id', 'plan-progress')
const open = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'plan-progress' })

const loaded = (answer: typeof Message.Type) =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(PlanProgressNoDeps, {})

    return scene.resolve(Load, answer)
  })

describe("the plan's progress in the top bar", () => {
  it.effect('reads the plan at mount and counts the steps done, naming the step in flight in its tip', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(PlanProgressNoDeps, {})
      scene.expectHas(Load.make())
      scene.resolve(Load, Message.Loaded({ plan }))
      scene.expect(chip).toHaveText('1/3 done')
      scene.expect(chip).toHaveAttribute('aria-label', 'Plan: 1 of 3 steps done')
      scene.expect(chip).toHaveAttribute('data-tip', 'Step 2 of 3 · Fix the bug')
      scene.expect(chip).toHaveAttribute('data-plan-progress', 'running')
    }),
  )

  it.effect('says "3 done" once every step is, as DSH does', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ plan: finished }))
      scene.expect(chip).toHaveText('3 done')
      scene.expect(chip).toHaveAttribute('data-plan-progress', 'done')
    }),
  )

  it.effect('opening re-reads the plan and lists every step with its status', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ plan }))
      scene.childEmit(Menu, 'plan-progress-menu', open).expectHas(Load.make())
      scene.resolve(Load, Message.Loaded({ plan: { ...plan, completed: 2, current: 3, label: 'Step 3 of 3' } }))
      scene.expect(chip).toHaveText('2/3 done')
      assert.deepStrictEqual(
        Locator.all(scene.root, Locator.attr('data-status')).map(row => row.attrs?.['data-status']),
        ['completed', 'in_progress', 'pending'],
      )
      scene.expect(Locator.attr('aria-label', 'Plan steps')).toHaveText(/Read the bug.*Fix the bug.*Prove it/su)
    }),
  )

  it.effect('draws nothing for a thread with no plan', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ plan: { ...plan, writes: 0, label: 'No plan', total: 0, completed: 0, current: null, steps: [] } }))
      scene.expect(chip).toBeAbsent()
      scene.expect(Locator.attr('data-plan-progress', 'none')).toExist()
    }),
  )

  it.effect('a failed read is a retry that says why', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Failed({ message: 'The plan could not be read (connection lost). Press to retry.' }))
      const retry = Locator.attr('data-plan-progress', 'failed')
      scene.expect(retry).toHaveAttribute('data-tip', 'The plan could not be read (connection lost). Press to retry.')
      scene.click(retry).expectHas(Load.make())
      scene.resolve(Load, Message.Loaded({ plan }))
      scene.expect(retry).toBeAbsent()
      scene.expect(chip).toHaveText('1/3 done')
    }),
  )
})
