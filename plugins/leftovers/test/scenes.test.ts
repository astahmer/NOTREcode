import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { uiContextCards } from '@notrecode/runtime-contracts/context-cards'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { leftoversList, leftoversPreview } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Leftovers panel's scenes (`plugins/leftovers/ui/scenes.ts`) answer its reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Leftovers panel scenes', () => {
  it('declares the entry states, a phone viewport and the populated tray', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/leftovers/ui/scenes.ts', scenes }]), [
      'leftovers-cleanup-card',
      'leftovers-cleanup-card-phone',
      'leftovers-cleanup-card-unknown',
      'leftovers-empty',
      'leftovers-error',
      'leftovers-loading',
      'leftovers-panel',
      'leftovers-panel-phone',
      'leftovers-settings',
      'leftovers-settings-phone',
    ])
  })

  it.effect('the populated scene decodes as leftovers.list and leftovers.preview: the copies, their reasons and the receipt', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('leftovers-panel')
      const listed = yield* kernel.client.invoke(leftoversList, {})
      assert.deepStrictEqual(
        listed.items.map(item => item.id),
        ['workspace:t1', 'jj-workspace:/dev/notrecode|agent-x', 'jj-workspace:/dev/notrecode|agent-y', 'workspace:t3', 'process:orphan-tsc'],
      )
      assert.deepStrictEqual(
        listed.kinds.map(kind => `${kind.kind}:${kind.count}`),
        ['workspace:2', 'jj-workspace:2', 'process:1'],
      )
      const receipt = yield* kernel.client.invoke(leftoversPreview, { action: 'remove', ids: ['workspace:t1'] })
      assert.strictEqual(receipt.token, 'scene-token')
      assert.deepStrictEqual(receipt.counts, { will: 1, blocked: 1, skipped: 0 })
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the Clean-up card scene decodes as ui.contextCards: four things go, the workspace with unlanded work stays', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('leftovers-cleanup-card')
      const cards = yield* kernel.client.invoke(uiContextCards, { threadId: 't1' })
      assert.deepStrictEqual(
        cards.map(card => [card.title, card.rows.map(row => row.value)]),
        [['Clean-up', ['Disable', 'Run', 'Stop', 'Delete', 'Keep']]],
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
