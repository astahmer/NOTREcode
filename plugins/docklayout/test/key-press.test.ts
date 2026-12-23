// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { KeyPress } from '../src/keys.ts'

const shown = { menuOpen: false, zen: false, closing: false }

/** A key press after `target` heard it, as the page's listener reads it. */
const pressed = (init: KeyboardEventInit, target: EventTarget = document.body) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

describe('what a key press asks of the layout', () => {
  it('Escape answers the close question first, then an open menu, then zen, else nothing', () => {
    const escape = pressed({ key: 'Escape' })
    assert.deepStrictEqual(KeyPress.messageFor(escape, { menuOpen: true, zen: true, closing: true }), { _tag: 'CancelledClose' })
    assert.deepStrictEqual(KeyPress.messageFor(escape, { menuOpen: true, zen: true, closing: false }), { _tag: 'ToggledMenu', menu: null })
    assert.deepStrictEqual(KeyPress.messageFor(escape, { ...shown, zen: true }), { _tag: 'Pressed', command: 'zen' })
    assert.isUndefined(KeyPress.messageFor(escape, shown))
  })

  it('a bound key runs its command and a digit picks the saved layout at that place', () => {
    assert.deepStrictEqual(KeyPress.messageFor(pressed({ code: 'KeyZ', ctrlKey: true, altKey: true }), shown), { _tag: 'Pressed', command: 'zen' })
    assert.deepStrictEqual(KeyPress.messageFor(pressed({ code: 'Digit2', ctrlKey: true, altKey: true }), shown), { _tag: 'ChosePreset', name: '', index: 2 })
    assert.isUndefined(KeyPress.messageFor(pressed({ code: 'KeyZ' }), shown))
  })

  it('a press while typing, or one something else answered, is not the layout’s', () => {
    assert.isUndefined(KeyPress.messageFor(pressed({ key: 'Escape' }, document.createElement('textarea')), { ...shown, menuOpen: true }))
    const answered = pressed({ key: 'Escape' })
    answered.preventDefault()
    assert.isUndefined(KeyPress.messageFor(answered, { ...shown, menuOpen: true }))
  })
})
