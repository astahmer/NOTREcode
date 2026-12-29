import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { deviceCockpitSettingsRead } from '../../../src/contracts/operations/settings.ts'
import { deviceCockpitStateWatch } from '../../../src/contracts/operations/state.ts'
import { deviceCockpitToolsPlan } from '../../../src/contracts/operations/tools.ts'
import scenes from '../../../ui/scenes.ts'

const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Device Cockpit scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/device-cockpit/ui/scenes.ts', scenes }]), [
      'device-cockpit-empty',
      'device-cockpit-error',
      'device-cockpit-live',
      'device-cockpit-loading',
      'device-cockpit-phone',
      'device-cockpit-populated',
      'device-cockpit-settings',
      'device-cockpit-settings-phone',
      'device-cockpit-setup',
    ])
  })

  it.effect('the populated scene decodes as state, settings and tool plan answers', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('device-cockpit-populated')
      const [state] = yield* Stream.runCollect(Stream.take(kernel.client.stream(deviceCockpitStateWatch, {}), 1))
      const settings = yield* kernel.client.invoke(deviceCockpitSettingsRead, {})
      const plan = yield* kernel.client.invoke(deviceCockpitToolsPlan, {})
      assert.isAbove(state?.devices.length ?? 0, 0)
      assert.isTrue(settings.useDevices)
      assert.strictEqual(plan.tools.length, 3)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the live scene opens an iPhone with its event stream fixtures', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('device-cockpit-live')
      const [state] = yield* Stream.runCollect(Stream.take(kernel.client.stream(deviceCockpitStateWatch, {}), 1))
      assert.strictEqual(state?.sessions.length, 1)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
