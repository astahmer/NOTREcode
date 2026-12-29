import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { workspacesLanding } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Workspaces board's scenes (`plugins/workspace/ui/scenes.ts`) answer `workspaces.landing` through its Schema. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Workspaces board scenes', () => {
  it('declares the entry states and a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/workspace/ui/scenes.ts', scenes }]), [
      'workspace-empty',
      'workspace-error',
      'workspace-history-phone',
      'workspace-history-populated',
      'workspace-loading',
      'workspace-phone',
      'workspace-populated',
      'workspace-project-pull-requests-phone',
      'workspace-project-pull-requests-populated',
      'workspace-pull-request-blocked',
      'workspace-pull-request-phone',
      'workspace-pull-request-populated',
      'workspace-pull-requests-empty',
      'workspace-pull-requests-error',
      'workspace-pull-requests-loading',
      'workspace-pull-requests-phone',
      'workspace-pull-requests-populated',
      'workspace-spare-all',
      'workspace-spare-held',
      'workspace-spare-phone',
      'workspace-spare-phone-long',
    ])
  })

  it.effect('the populated scene holds every state, each project counted as its rows say', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('workspace-populated')
      const board = yield* kernel.client.invoke(workspacesLanding, {})
      const states = new Set(board.projects.flatMap(project => project.rows.map(row => row.state)))
      assert.deepStrictEqual([...states].toSorted(), ['blocked', 'clean', 'needs-you', 'ready', 'stale'])
      for (const project of board.projects) assert.strictEqual(project.counts.ready, project.rows.filter(row => row.state === 'ready').length)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
