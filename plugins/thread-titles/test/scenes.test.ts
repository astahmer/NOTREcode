import { assert, describe, it } from '@effect/vitest'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import scenes from '../ui/scenes.ts'

describe('the Generated titles setting scenes', () => {
  it('declares the four states and a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/thread-titles/ui/scenes.ts', scenes }]), [
      'thread-titles-empty',
      'thread-titles-error',
      'thread-titles-loading',
      'thread-titles-phone',
      'thread-titles-populated',
    ])
  })
})
