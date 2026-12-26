import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { runsList } from '../src/index.ts'
import scenes from '../ui/scenes.ts'

/** The Runs panel's scenes (`plugins/runs/ui/scenes.ts`) answer `runs.list` through its own Schema. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Runs panel scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/runs/ui/scenes.ts', scenes }]), [
      'runs-at-work-error',
      'runs-at-work-five',
      'runs-at-work-forty',
      'runs-at-work-one',
      'runs-empty',
      'runs-error',
      'runs-loading',
      'runs-phone',
      'runs-populated',
    ])
  })

  it.effect('the populated scene decodes as runs.list: a failed run, one waiting for approval, two running', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('runs-populated')
      const rows = yield* kernel.client.invoke(runsList, { limit: 50 })
      assert.deepStrictEqual(
        rows.map(row => row.state),
        ['running', 'running', 'waitingApproval', 'failed', 'completed', 'completed', 'cancelled'],
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
