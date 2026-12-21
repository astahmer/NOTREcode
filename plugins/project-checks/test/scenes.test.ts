import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { checksGet } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The check results card's scenes (`plugins/project-checks/ui/scenes.ts`) answer `checks.get` through its Schema. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the check results card scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/project-checks/ui/scenes.ts', scenes }]), [
      'project-checks-empty',
      'project-checks-error',
      'project-checks-loading',
      'project-checks-phone',
      'project-checks-populated',
    ])
  })

  it.effect('the populated receipt decodes as checks.get: a passing check, and a failing one with its file, diff and excerpt', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('project-checks-populated')
      const receipt = yield* kernel.client.invoke(checksGet, { threadId: 't1', callId: 'call-checks-1' })
      assert.strictEqual(receipt.status, 'failed')
      assert.deepStrictEqual(
        receipt.results.map(result => result.status),
        ['passed', 'passed', 'failed'],
      )
      const failure = receipt.results[2]?.tests?.failures[0]
      assert.isAbove(failure?.diff.length ?? 0, 0)
      assert.isTrue(failure?.excerpt.some(line => line.failing))
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the empty receipt ran no check: every declared one was skipped for its paths', () =>
    Effect.gen(function* () {
      const receipt = yield* kernelFor('project-checks-empty').client.invoke(checksGet, { threadId: 't1', callId: 'call-checks-1' })
      assert.deepStrictEqual(receipt.results, [])
      assert.isAbove(receipt.skipped.length, 0)
    }),
  )
})
