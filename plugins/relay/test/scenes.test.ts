import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { devicesList } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** Settings › Devices' scenes (`plugins/relay/ui/scenes.ts`) answer `devices.list` and `relay.status` through their own Schemas. */
describe('the Devices scenes', () => {
  it('declares the four entry states plus the non-owner page and a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/relay/ui/scenes.ts', scenes }]), [
      'relay-devices-empty',
      'relay-devices-error',
      'relay-devices-loading',
      'relay-devices-not-owner',
      'relay-devices-phone',
      'relay-devices-populated',
    ])
  })

  it.effect('the populated scene answers devices.list with an owner device, a paired phone and one waiting for its code', () =>
    Effect.gen(function* () {
      const found = scenes.scenes.find(each => each.id === 'relay-devices-populated')
      assert.isDefined(found)
      const kernel = yield* SceneKernel.make({ scene: 'relay-devices-populated', fixtures: found?.fixtures ?? [] })
      const listed = yield* kernel.client.invoke(devicesList, {})
      assert.strictEqual(listed.devices.length, 3)
      assert.isTrue(
        listed.devices.some(device => device.owner),
        'one row is the owner’s own',
      )
      assert.isTrue(
        listed.devices.some(device => device.confirmedAt === null),
        'one row still waits for its match code',
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
