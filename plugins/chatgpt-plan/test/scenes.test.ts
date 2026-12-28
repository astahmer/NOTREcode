import { assert, describe, it } from '@effect/vitest'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { Effect } from 'effect'
import { planStatus } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

describe('the ChatGPT plan scenes', () => {
  it('declare each state of the page, and the phone', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/chatgpt-plan/ui/scenes.ts', scenes }]), [
      'chatgpt-plan-empty',
      'chatgpt-plan-error',
      'chatgpt-plan-loading',
      'chatgpt-plan-not-granted',
      'chatgpt-plan-phone',
      'chatgpt-plan-phone-empty',
      'chatgpt-plan-phone-line',
      'chatgpt-plan-phone-waiting',
      'chatgpt-plan-populated',
      'chatgpt-plan-populated-line',
      'chatgpt-plan-waiting',
    ])
  })

  it.effect('the signed-in scene decodes as chatgptPlan.status, with an invented address', () =>
    Effect.gen(function* () {
      const found = scenes.scenes.find(each => each.id === 'chatgpt-plan-populated')
      assert.isDefined(found)
      const kernel = yield* SceneKernel.make({ scene: found.id, fixtures: found.fixtures })
      const status = yield* kernel.client.invoke(planStatus, {})
      assert.strictEqual(status.state, 'signed-in')
      assert.strictEqual(status.email, 'person@example.test')
    }),
  )
})
