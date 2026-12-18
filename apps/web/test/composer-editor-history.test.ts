// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { ComposerEditor, defineComposerEditor } from '@notrecode/threads/web/composer-editor'

/**
 * Owner 2026-12-18: Cmd+Z in the composer did not bring back an image or reference chip that Backspace removed. The field
 * redraws its references by rebuilding its DOM, which the browser's own Undo cannot step over, so the editor keeps its
 * own history of drafts.
 */

const editor = (value: string) => {
  defineComposerEditor()
  const field = document.createElement(ComposerEditor.tag)
  assert.instanceOf(field, ComposerEditor)
  document.body.replaceChildren(field)
  field.imageTokens = ['@Image1']
  field.value = value
  field.focus()
  return field
}

const chip = (field: ComposerEditor) => field.querySelector('[data-token="@Image1"]')

/** What a browser does when Backspace removes the chip whole: the node goes, and one `input` event says so. */
const backspaceChip = (field: ComposerEditor) => {
  chip(field)?.remove()
  field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
}

/** What a browser does when a key is typed at the end of the draft: the character lands in its last text node. */
const typeAtEnd = (field: ComposerEditor, text: string) => {
  const last = field.lastChild
  assert.instanceOf(last, Text)
  last.textContent = `${last.textContent}${text}`
  field.setSelectionRange(field.value.length, field.value.length)
  field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
}

const press = (field: ComposerEditor, init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  field.dispatchEvent(event)
  return event
}

describe('the composer keeps its own Undo and Redo', () => {
  it('Cmd+Z brings back an image chip Backspace removed, and Cmd+Shift+Z removes it again', () => {
    const field = editor('see @Image1 now')
    backspaceChip(field)
    assert.strictEqual(field.value, 'see  now')
    assert.isTrue(press(field, { key: 'z', metaKey: true }).defaultPrevented)
    assert.strictEqual(field.value, 'see @Image1 now')
    assert.isNotNull(chip(field), 'the token comes back drawn as a chip')
    press(field, { key: 'z', metaKey: true, shiftKey: true })
    assert.strictEqual(field.value, 'see  now')
    assert.isNull(chip(field))
  })

  it('the browser’s own history input (a phone’s shake, the Edit menu) steps the same history', () => {
    const field = editor('see @Image1 now')
    backspaceChip(field)
    const undo = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'historyUndo' })
    field.dispatchEvent(undo)
    assert.isTrue(undo.defaultPrevented)
    assert.strictEqual(field.value, 'see @Image1 now')
    field.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'historyRedo' }))
    assert.strictEqual(field.value, 'see  now')
  })

  it('takes back a typed word in one step, and reports each step as the draft', () => {
    const field = editor('hi')
    typeAtEnd(field, ' ')
    typeAtEnd(field, 'y')
    typeAtEnd(field, 'o')
    const drafted: Array<string> = []
    field.addEventListener(ComposerEditor.drafted, event => {
      if (event instanceof CustomEvent) drafted.push(String(event.detail.value))
    })
    press(field, { key: 'z', ctrlKey: true })
    assert.strictEqual(field.value, 'hi ')
    press(field, { key: 'z', ctrlKey: true })
    assert.strictEqual(field.value, 'hi')
    press(field, { key: 'y', ctrlKey: true })
    assert.strictEqual(field.value, 'hi ')
    assert.deepStrictEqual(drafted, ['hi ', 'hi', 'hi '])
  })

  it('a new edit after Undo drops what Redo would have brought back', () => {
    const field = editor('see @Image1 now')
    backspaceChip(field)
    press(field, { key: 'z', metaKey: true })
    typeAtEnd(field, '!')
    press(field, { key: 'z', metaKey: true, shiftKey: true })
    assert.strictEqual(field.value, 'see @Image1 now!')
  })

  it('a draft written from outside (sent, recalled, another device) starts a new history', () => {
    const field = editor('one')
    typeAtEnd(field, ' two')
    field.value = ''
    press(field, { key: 'z', metaKey: true })
    assert.strictEqual(field.value, '')
  })
})
