import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { notificationsPreferences } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** Settings › Notification rules' scenes (`plugins/notification-routing/ui/scenes.ts`) answer its read through its Schema. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Notification rules scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/notification-routing/ui/scenes.ts', scenes }]), [
      'notification-routing-empty',
      'notification-routing-error',
      'notification-routing-loading',
      'notification-routing-phone',
      'notification-routing-populated',
    ])
  })

  it.effect('the populated scene decodes as notifications.preferences: a weekday window, two channels to interrupt with, one muted thread', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('notification-routing-populated')
      const view = yield* kernel.client.invoke(notificationsPreferences, {})
      assert.deepStrictEqual(view.quietWindows[0]?.quiet.days, ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'])
      assert.deepStrictEqual(view.channels, ['desktop', 'push', 'in-app'])
      assert.strictEqual(view.rules.filter(rule => rule.subject !== null).length, 1)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
