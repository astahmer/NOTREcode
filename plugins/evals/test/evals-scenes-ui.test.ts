// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { CreateEval, EvalsNoDeps, LoadEvals } from '../src/ui/evals.ts'
import scenes from '../ui/scenes.ts'

/**
 * The Evals panel from its scenes (`plugins/evals/ui/scenes.ts`): the real island, reading each scene's fake kernel as the
 * page's connection, as the browser showcase and the screenshot runner mount it. Each answer decodes through the
 * operations' own output Schemas, so a scene that drifted from `evals.tasks` or `evals.history` fails here.
 */

const kernelFor = (id: string) => {
  const scene = scenes.scenes.find(each => each.id === id)
  assert.isDefined(scene, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: scene.fixtures }))
}

const evalsOn = (id: string) =>
  Effect.gen(function* () {
    const kernel = kernelFor(id)
    const component = EvalsNoDeps.pipe(Component.provide([LoadEvals.layer, CreateEval.layer]))
    return yield* HtmlPlay.make(component, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, KernelClient.of(kernel.client)))
  })

describe('the Evals panel from its scenes', () => {
  it('declares the four states plus a phone viewport', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'evals-empty empty desktop',
        'evals-loading loading desktop',
        'evals-error error desktop',
        'evals-populated populated desktop',
        'evals-phone phone phone',
      ],
    )
  })

  it.effect('populated: one row per task and configuration, a failed one marked', () =>
    Effect.gen(function* () {
      const play = yield* evalsOn('evals-populated')
      yield* play.expect(Locator.attr('data-eval-task')).toHaveCount(2)
      yield* play.expect(Locator.attr('data-eval-result')).toHaveCount(4)
      yield* play.expect(Locator.attr('data-eval-result', 'mxabwm4i-fzyz/plan-lockout/executor')).toHaveText(/fail.*score 0\.42/)
    }),
  )

  it.effect('empty: the tasks are listed and the results name the commands that make one', () =>
    Effect.gen(function* () {
      const play = yield* evalsOn('evals-empty')
      yield* play.expect(Locator.attr('data-eval-results-empty')).toHaveText(/notre evals estimate, then notre evals run/)
    }),
  )

  it.effect('error: the failed read is an alert, and no empty state claims nothing ran', () =>
    Effect.gen(function* () {
      const play = yield* evalsOn('evals-error')
      yield* play.expect(HtmlLocator.role('alert')).toHaveText(/the eval results could not be read/)
      yield* play.expect(Locator.attr('data-eval-results-empty')).toBeAbsent()
    }),
  )
})
