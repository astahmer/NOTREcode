import { assert, describe, it } from '@effect/vitest'
import { processesList } from '@notrecode/processes/contracts'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { projectScriptsList } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The ▶ menu's scenes (`plugins/project-scripts/ui/scenes.ts`) answer its two reads through their own Schemas. */
describe('the project scripts scenes', () => {
  it('declares the entry states, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/project-scripts/ui/scenes.ts', scenes }]), [
      'project-scripts-empty',
      'project-scripts-error',
      'project-scripts-loading',
      'project-scripts-populated',
    ])
  })

  it.effect('the populated scene decodes as projectScripts.list and processes.list: three scripts, the dev server running', () =>
    Effect.gen(function* () {
      const found = scenes.scenes.find(each => each.id === 'project-scripts-populated')
      assert.isDefined(found)
      const kernel = yield* SceneKernel.make({ scene: 'project-scripts-populated', fixtures: found.fixtures })
      assert.deepStrictEqual(
        (yield* kernel.client.invoke(projectScriptsList, {})).scripts.map(script => script.id),
        ['dev', 'test', 'storybook'],
      )
      assert.deepStrictEqual(
        (yield* kernel.client.invoke(processesList, {})).filter(process => process.status === 'running').map(process => process.name),
        ['script:dev'],
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
