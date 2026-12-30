import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { PromptLinkDraft } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The prompt-link scenes (`plugins/notret3-prompt-links/ui/scenes.ts`) answer the operations through their Schemas. */
describe('the prompt-link scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/notret3-prompt-links/ui/scenes.ts', scenes }]), [
      'notret3-prompt-links-empty',
      'notret3-prompt-links-error',
      'notret3-prompt-links-loading',
      'notret3-prompt-links-phone',
      'notret3-prompt-links-populated',
    ])
  })

  it('every answer decodes as promptLinks.open, and the populated one carries a draft with its note', () => {
    const answers = scenes.scenes.flatMap(scene => scene.fixtures.flatMap(fixture => (fixture.reply.ok ? [fixture.reply.output] : [])))
    const decoded = answers.map(answer => Schema.decodeUnknownSync(PromptLinkDraft)(answer))
    assert.lengthOf(decoded, 2)
    assert.strictEqual(decoded[0]?.prompt, 'Fix the failing build')
    assert.deepStrictEqual(decoded[0]?.project, { path: '/dev/widget', name: 'widget' })
    assert.strictEqual(decoded[0]?.notes[0]?.code, 'model-unknown')
  })
})
