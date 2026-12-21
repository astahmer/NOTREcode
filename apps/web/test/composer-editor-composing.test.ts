// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { ComposerEditor, defineComposerEditor } from '@notrecode/threads/web/composer-editor'

/**
 * Multiplayer M76 ("the text I type is written twice"): the shared composer's binder takes the field against the draft
 * when a word commits, so it must know whether a composition is open even when it began before the binder listened, and
 * the field must give back exactly the text it was given, or the binder would read a difference that is not an edit.
 */

const editor = () => {
  defineComposerEditor()
  const field = document.createElement(ComposerEditor.tag)
  assert.instanceOf(field, ComposerEditor)
  document.body.replaceChildren(field)
  field.imageTokens = ['@Image1']
  return field
}

describe('the composer editor as a shared field', () => {
  it('answers whether a composition is open, already closed for a listener added after it', () => {
    const field = editor()
    assert.isFalse(field.composing)
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    assert.isTrue(field.composing)
    // A binder registers its listeners after the editor's: at its compositionend the word is already committed.
    const seen: Array<boolean> = []
    field.addEventListener('compositionend', () => seen.push(field.composing))
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'mot' }))
    assert.deepStrictEqual(seen, [false])
  })

  it('gives back the text it was given: lines, a trailing newline, a reference', () => {
    const field = editor()
    for (const text of ['one\ntwo', 'ends with a line\n', 'see @Image1 here', '  spaced  out  ', 'é à ü 日本語']) {
      field.value = text
      assert.strictEqual(field.value, text)
    }
  })
})
