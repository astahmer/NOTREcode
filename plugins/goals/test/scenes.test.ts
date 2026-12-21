import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { uiContextCards } from '@notrecode/runtime-contracts/context-cards'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import scenes from '../ui/scenes.ts'

/** The Goal card's scenes (`plugins/goals/ui/scenes.ts`) answer `ui.contextCards` through its own Schema. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Goal card scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/goals/ui/scenes.ts', scenes }]), [
      'goals-card',
      'goals-card-empty',
      'goals-card-error',
      'goals-card-loading',
      'goals-card-phone',
    ])
  })

  it.effect('the populated scene decodes as ui.contextCards: one paused Goal card that says why it stopped', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('goals-card')
      const cards = yield* kernel.client.invoke(uiContextCards, { threadId: 't1' })
      assert.deepStrictEqual(
        cards.map(card => [card.id, card.needs]),
        [['goals.goal', 'paused']],
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
