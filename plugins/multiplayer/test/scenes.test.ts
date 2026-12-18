import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { multiplayerExposure, multiplayerStatus, multiplayerSummary } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** Settings › Multiplayer's scenes (`plugins/multiplayer/ui/scenes.ts`) answer its reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Multiplayer scenes', () => {
  it('declares the entry states, the chip and a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/multiplayer/ui/scenes.ts', scenes }]), [
      'multiplayer-empty',
      'multiplayer-error',
      'multiplayer-loading',
      'multiplayer-phone',
      'multiplayer-populated',
      'multiplayer-populated-chip',
    ])
  })

  it.effect('the populated scene decodes as multiplayer.status and multiplayer.exposure', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('multiplayer-populated')
      const status = yield* kernel.client.invoke(multiplayerStatus, {})
      assert.deepStrictEqual(
        status.options.filter(option => !option.available).map(option => option.plugin),
        ['share-links', 'share-links'],
      )
      const inventory = yield* kernel.client.invoke(multiplayerExposure, {})
      assert.deepStrictEqual(
        inventory.rows.map(row => row.kind),
        ['invitation', 'guest', 'rule'],
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the chip scene decodes as multiplayer.summary', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('multiplayer-populated-chip')
      const summary = yield* kernel.client.invoke(multiplayerSummary, { thread: 't1' })
      assert.strictEqual(summary.line, '1 guest')
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
