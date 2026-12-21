import { assert, describe, it } from '@effect/vitest'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import scenes from '../ui/scenes.ts'

/** The code viewer's scenes (`plugins/code-viewer/ui/scenes.ts`) are the states the scene runner and screenshots draw. */
describe('the code viewer scenes', () => {
  it('declares the empty, loading, error, populated and phone states', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/code-viewer/ui/scenes.ts', scenes }]), [
      'code-viewer-empty',
      'code-viewer-error',
      'code-viewer-loading',
      'code-viewer-phone',
      'code-viewer-populated',
    ])
  })
})
