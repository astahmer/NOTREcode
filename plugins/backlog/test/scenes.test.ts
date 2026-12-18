import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { backlogList, backlogReady } from '../src/contracts.ts'
import { why } from '../src/ui/ready.ts'
import scenes from '../ui/scenes.ts'

/** The Backlog scenes (`plugins/backlog/ui/scenes.ts`) answer the board's and the Ready work panel's reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Backlog scenes', () => {
  it('declares the board’s entry states, its Feed layout, the Ready work panel and their phone viewports', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/backlog/ui/scenes.ts', scenes }]), [
      'backlog-empty',
      'backlog-error',
      'backlog-feed',
      'backlog-feed-phone',
      'backlog-item-phone',
      'backlog-loading',
      'backlog-phone',
      'backlog-populated',
      'backlog-ready',
      'backlog-ready-phone',
    ])
  })

  it.effect('the feed scene answers the populated board, with an inbox for the capture box to triage', () =>
    Effect.gen(function* () {
      const board = yield* kernelFor('backlog-feed').client.invoke(backlogList, {})
      assert.isAtLeast(board.items.filter(item => item.status === 'backlog').length, 3)
    }),
  )

  it.effect('the Ready work scene decodes as backlog.ready: ready items first, then each waiting one with its reasons', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('backlog-ready')
      const entries = yield* kernel.client.invoke(backlogReady, {})
      const firstWaiting = entries.findIndex(entry => !entry.ready)
      assert.isAbove(firstWaiting, 0)
      assert.isTrue(entries.slice(firstWaiting).every(entry => !entry.ready && entry.reasons.length > 0))
      assert.deepStrictEqual(entries.filter(entry => entry.id === 'k3f9').map(why), ['in progress (doing) · claimed by explorer · 1 open child'])
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
