import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { leftoversList } from '@notrecode/leftovers/contracts'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { diskUsage } from '../src/index.ts'
import scenes from '../ui/scenes.ts'

/** The Storage panel's scenes answer its one read through their own Schemas; the phone scene is the same disk, narrow. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Storage panel scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/disk/ui/scenes.ts', scenes }]), [
      'disk-empty',
      'disk-error',
      'disk-loading',
      'disk-phone',
      'disk-populated',
    ])
  })

  it.effect('the populated scene decodes as a disk.usage answer with a reclaimable workspace and a blocked one', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('disk-populated')
      const usage = yield* kernel.client.invoke(diskUsage, {})
      assert.isAbove(usage.threads.length, 1)
      assert.isTrue(
        usage.threads.some(thread => thread.blocked !== null),
        'one workspace is in use',
      )
      assert.isTrue(usage.stores.length >= 1)
      const listed = yield* kernel.client.invoke(leftoversList, { kinds: ['workspace', 'unlanded-thread'] })
      assert.strictEqual(listed.items.length, 2)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
