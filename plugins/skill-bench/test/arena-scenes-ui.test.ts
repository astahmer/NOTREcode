// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect } from 'effect'
import { ArenaNoDeps, DraftTasks, EstimateMatch, LoadArena, LoadBoard, OpenMatch, PlayMatch, ReadRoutes } from '../src/ui/arena.ts'
import scenes from '../ui/scenes.ts'

/**
 * The Skill arena from its scenes (`plugins/skill-bench/ui/scenes.ts`): the real island, reading each scene's fake kernel
 * as the page's connection. Each answer decodes through the operations' own output Schemas, so a scene that drifted from
 * `skillbench.match` or `skillbench.leaderboard` fails here.
 */

const arenaOn = (id: string) =>
  Effect.gen(function* () {
    const scene = scenes.scenes.find(each => each.id === id)
    assert.isDefined(scene, `scene ${id} is declared`)
    const kernel = yield* SceneKernel.make({ scene: id, fixtures: scene.fixtures })
    const component = ArenaNoDeps.pipe(
      Component.provide([LoadArena.layer, LoadBoard.layer, OpenMatch.layer, ReadRoutes.layer, EstimateMatch.layer, DraftTasks.layer, PlayMatch.layer]),
    )
    return yield* HtmlPlay.make(component, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, KernelClient.of(kernel.client)))
  })

describe('the Skill arena from its scenes', () => {
  it('declares the four states plus a phone viewport', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'skill-bench-empty empty desktop',
        'skill-bench-loading loading desktop',
        'skill-bench-error error desktop',
        'skill-bench-populated populated desktop',
        'skill-bench-phone phone phone',
        'skill-bench-contest populated desktop',
        'skill-bench-contest-phone phone phone',
      ],
    )
  })

  it.effect('populated: the open match shows its verdict, its rounds and the leaderboard', () =>
    Effect.gen(function* () {
      const play = yield* arenaOn('skill-bench-populated')
      yield* play.expect(Locator.attr('data-arena-verdict')).toHaveCount(1)
      yield* play.expect(Locator.attr('data-arena-leaderboard')).toHaveCount(1)
      yield* play.expect(Locator.attr('data-arena-empty')).toBeAbsent()
    }),
  )

  it.effect('contest: the ranking opens over its top duel', () =>
    Effect.gen(function* () {
      const play = yield* arenaOn('skill-bench-contest')
      yield* play.expect(Locator.attr('data-arena-contest-rank')).toHaveCount(3)
      yield* play.expect(Locator.attr('data-arena-duel')).toHaveCount(3)
      yield* play.expect(Locator.attr('data-arena-verdict')).toHaveCount(1)
    }),
  )

  it.effect('empty: the panel names the button and the commands that play a match', () =>
    Effect.gen(function* () {
      const play = yield* arenaOn('skill-bench-empty')
      yield* play.expect(Locator.attr('data-arena-empty')).toHaveText(/notre skill-bench estimate, then notre skill-bench run/)
    }),
  )

  it.effect('error: the failed read is an alert, and no empty state claims nothing was played', () =>
    Effect.gen(function* () {
      const play = yield* arenaOn('skill-bench-error')
      yield* play.expect(HtmlLocator.role('alert')).toHaveText(/the skill matches could not be read/)
      yield* play.expect(Locator.attr('data-arena-empty')).toBeAbsent()
    }),
  )
})
