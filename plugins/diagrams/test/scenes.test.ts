import { assert, describe, it } from '@effect/vitest'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import scenes from '../ui/scenes.ts'

/** The Mermaid block's scenes (`plugins/diagrams/ui/scenes.ts`): the island reads no operation, so none answers one. */
describe('the diagrams scenes', () => {
  it('declares the entry states and a phone viewport, with no fixture', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/diagrams/ui/scenes.ts', scenes }]), [
      'diagrams-empty',
      'diagrams-error',
      'diagrams-loading',
      'diagrams-phone',
      'diagrams-populated',
    ])
    assert.isTrue(scenes.scenes.every(scene => scene.fixtures.length === 0))
  })
})
