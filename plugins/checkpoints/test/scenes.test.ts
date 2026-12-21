import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { checkpointsDiff, checkpointsList } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Checkpoints panel's scenes (`plugins/checkpoints/ui/scenes.ts`) answer its reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Checkpoints scenes', () => {
  it('declares the entry states and a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/checkpoints/ui/scenes.ts', scenes }]), [
      'checkpoints-empty',
      'checkpoints-error',
      'checkpoints-loading',
      'checkpoints-phone',
      'checkpoints-populated',
    ])
  })

  it.effect('the populated scene opens the diff since its oldest row', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('checkpoints-populated')
      const rows = yield* kernel.client.invoke(checkpointsList, { threadId: 't1' })
      const oldest = rows.toSorted((left, right) => left.createdAt - right.createdAt)[0]
      assert.isDefined(oldest)
      const diff = yield* kernel.client.invoke(checkpointsDiff, { checkpointId: oldest.id })
      assert.strictEqual(diff.checkpointId, oldest.id)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
