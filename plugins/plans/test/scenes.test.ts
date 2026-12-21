import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { plansGet, plansList } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Plans panel's scenes (`plugins/plans/ui/scenes.ts`) answer its reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Plans scenes', () => {
  it('declares the entry states, the parked checkpoint and a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/plans/ui/scenes.ts', scenes }]), [
      'plans-empty',
      'plans-error',
      'plans-loading',
      'plans-parked',
      'plans-phone',
      'plans-populated',
    ])
  })

  it.effect('the populated scene decodes as plans.list and plans.get: three plans, the open one at a production gate', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('plans-populated')
      const rows = yield* kernel.client.invoke(plansList, {})
      assert.deepStrictEqual(
        rows.map(row => row.state),
        ['waitingApproval', 'waiting', 'completed'],
      )
      const read = yield* kernel.client.invoke(plansGet, { id: 'p-gate' })
      assert.strictEqual(read.plan?.steps.at(-1)?.condition._tag, 'Approval')
      assert.isNotNull(read.plan?.run.pendingApproval)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the parked scene waits on plan.extend, the event Give more rounds delivers', () =>
    Effect.gen(function* () {
      const read = yield* kernelFor('plans-parked').client.invoke(plansGet, { id: 'p-park' })
      assert.strictEqual(read.plan?.run.pendingWait?.event, 'plan.extend')
    }),
  )
})
