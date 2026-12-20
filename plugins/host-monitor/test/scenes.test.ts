import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { hostMetrics, hostProcesses } from '../src/index.ts'
import scenes from '../ui/scenes.ts'

/** The Host panel's scenes (`plugins/host-monitor/ui/scenes.ts`) answer the panel's two reads through their own Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Host panel scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/host-monitor/ui/scenes.ts', scenes }]), [
      'host-monitor-empty',
      'host-monitor-error',
      'host-monitor-loading',
      'host-monitor-phone',
      'host-monitor-populated',
      'host-monitor-worker',
    ])
  })

  it.effect('the populated scene decodes as host.metrics and host.processes answers', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('host-monitor-populated')
      const metrics = yield* kernel.client.invoke(hostMetrics, {})
      const processes = yield* kernel.client.invoke(hostProcesses, {})
      assert.isAbove(metrics.notrecode.length, 0)
      assert.isTrue(
        processes.processes.some(row => row.owner === null),
        'the person’s own process has no owner',
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
