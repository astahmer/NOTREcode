import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { startersList } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The starter tasks' scenes (`plugins/starters/ui/scenes.ts`) answer `starters.list` through its Schema. */
describe('the starter tasks scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/starters/ui/scenes.ts', scenes }]), [
      'starters-empty',
      'starters-error',
      'starters-loading',
      'starters-phone',
      'starters-populated',
    ])
  })

  it('every answer decodes as starters.list, and the populated one offers three tasks', () => {
    const answers = scenes.scenes.flatMap(scene => scene.fixtures.flatMap(fixture => (fixture.reply.ok ? [fixture.reply.output] : [])))
    const decoded = answers.map(answer => Schema.decodeUnknownSync(startersList.output)(answer))
    assert.deepStrictEqual(
      decoded.map(answer => answer.tasks.length),
      [0, 3, 3],
    )
  })
})
