import { assert, describe, it } from '@effect/vitest'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import scenes from '../ui/scenes.ts'
import { sceneDraft } from '../src/scene-draft.ts'

/** The drawer's scenes (`plugins/draft-names/ui/scenes.ts`): a named file asks which one is meant, on a desktop and a phone. */
describe('the draft-names scenes', () => {
  it('declares the four entry states and the phone one', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/draft-names/ui/scenes.ts', scenes }]), [
      'draft-names-empty',
      'draft-names-error',
      'draft-names-loading',
      'draft-names-phone',
      'draft-names-populated',
    ])
  })

  it('answers the file list with the file the draft names, in the two scenes that show a question', () => {
    assert.isTrue(sceneDraft.text.includes(sceneDraft.file), 'the draft names the file its list answers with')
    for (const scene of scenes.scenes.filter(each => each.state === 'populated' || each.state === 'phone')) {
      const answer = scene.fixtures.find(fixture => fixture.operation === 'fs.mentions')
      assert.deepStrictEqual(
        answer?.reply,
        { ok: true, output: { paths: [sceneDraft.file, 'billing/invoices.ts', 'billing/tax.ts'], total: 3, truncated: false } },
        scene.id,
      )
    }
  })
})
