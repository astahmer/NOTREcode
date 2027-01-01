// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { ComposerOffer } from '@notrecode/runtime-contracts/composer-suggestions'
import { ComposerEditor, defineComposerEditor } from '@notrecode/threads/web/composer-editor'

/**
 * The composer field draws the text a plugin offers (`ComposerSuggestion`) and answers its keys: Tab or → takes it as
 * typing, Escape tells the composer to leave it, and an open `@` or `/` list, an IME or a modifier keeps the key the field's.
 */

const message: ComposerOffer = { source: 'next-prompt.next', offers: 'empty', for: 't1 r1', text: 'Run the tests' }

const editor = () => {
  defineComposerEditor()
  const field = document.createElement(ComposerEditor.tag)
  assert.instanceOf(field, ComposerEditor)
  document.body.replaceChildren(field)
  field.focus()
  return field
}

const key = (field: ComposerEditor, init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  field.dispatchEvent(event)
  return event
}

describe('the composer field with an offered text', () => {
  it('draws an offered message where the placeholder stands, and takes it with Tab as the draft', () => {
    const field = editor()
    field.suggestion = message
    assert.strictEqual(field.getAttribute('data-suggestion'), 'Run the tests')
    const typed: Array<string> = []
    field.addEventListener('input', () => typed.push(field.value))
    const tab = key(field, { key: 'Tab' })
    assert.isTrue(tab.defaultPrevented)
    assert.strictEqual(field.value, 'Run the tests')
    assert.isAbove(typed.length, 0)
    // A draft with words no longer draws the message.
    assert.isFalse(field.hasAttribute('data-suggestion'))
  })

  it('Escape asks the composer to leave the offer and keeps the draft', () => {
    const field = editor()
    field.suggestion = message
    const left: Array<unknown> = []
    field.addEventListener(ComposerEditor.dismissedSuggestion, event => left.push(event instanceof CustomEvent ? event.detail : null))
    assert.isTrue(key(field, { key: 'Escape' }).defaultPrevented)
    assert.deepStrictEqual(left, [{ key: 'next-prompt.next empty t1 r1 Run the tests' }])
    assert.strictEqual(field.value, '')
  })

  it('leaves Tab to the page while the @ list is open, an IME composes or a modifier is held', () => {
    const field = editor()
    field.suggestion = message
    field.setAttribute('aria-expanded', 'true')
    assert.isFalse(key(field, { key: 'Tab' }).defaultPrevented)
    field.setAttribute('aria-expanded', 'false')
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    assert.isFalse(field.hasAttribute('data-suggestion'))
    assert.isFalse(key(field, { key: 'Tab' }).defaultPrevented)
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
    assert.isFalse(key(field, { key: 'Tab', shiftKey: true }).defaultPrevented)
    assert.strictEqual(field.value, '')
  })

  it('draws a completion after the last word only, and → adds it to the draft', () => {
    const field = editor()
    field.value = 'fix the'
    field.suggestion = { source: 'complete.words', offers: 'typing', for: 'fix the', text: ' failing test' }
    assert.strictEqual(field.getAttribute('data-suggestion-after'), ' failing test')
    assert.isFalse(field.hasAttribute('data-suggestion'))
    assert.isTrue(key(field, { key: 'ArrowRight' }).defaultPrevented)
    assert.strictEqual(field.value, 'fix the failing test')
    assert.isFalse(field.hasAttribute('data-suggestion-after'))
  })
})
