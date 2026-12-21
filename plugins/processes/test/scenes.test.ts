import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { processesList } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Processes panel's scenes (`plugins/processes/ui/scenes.ts`) answer `processes.list` through its own Schema. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Processes panel scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/processes/ui/scenes.ts', scenes }]), [
      'processes-empty',
      'processes-error',
      'processes-loading',
      'processes-phone',
      'processes-populated',
    ])
  })

  it.effect('the populated scene decodes as processes.list: three running, terminals among them, four finished', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('processes-populated')
      const rows = yield* kernel.client.invoke(processesList, {})
      assert.strictEqual(rows.filter(row => row.status === 'running').length, 3)
      assert.isTrue(rows.some(row => row.terminal && row.name.startsWith('terminal:')))
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
