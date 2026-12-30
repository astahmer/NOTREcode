import { assert, describe, it } from '@effect/vitest'
import { type KeyMeaning, PageInput } from '../src/ui/page-input.ts'

/** What a person's keys and typed text become on the page: which go to it, which stay NOTREcode's, and in which shape. */

const typed = (key: string, held: Partial<Parameters<typeof PageInput.keyMeaning>[0]> = {}) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  altGraph: false,
  ...held,
})

describe('a key pressed on the page', () => {
  it('goes to the page as it is, and stays down until it is released', () => {
    assert.deepStrictEqual(PageInput.keyMeaning(typed('a'), false), { _tag: 'send', events: [{ _tag: 'KeyDown', key: 'a' }], held: 'a' })
    assert.deepStrictEqual(PageInput.keyMeaning(typed('Enter'), true), { _tag: 'send', events: [{ _tag: 'KeyDown', key: 'Enter' }], held: 'Enter' })
  })

  it('carries the shortcut key of the machine the browser runs on, whole, so none stays down', () => {
    const selectAll: KeyMeaning = {
      _tag: 'send',
      events: [
        { _tag: 'KeyDown', key: 'ControlOrMeta' },
        { _tag: 'KeyDown', key: 'a' },
        { _tag: 'KeyUp', key: 'a' },
        { _tag: 'KeyUp', key: 'ControlOrMeta' },
      ],
    }
    assert.deepStrictEqual(PageInput.keyMeaning(typed('a', { metaKey: true }), true), selectAll)
    assert.deepStrictEqual(PageInput.keyMeaning(typed('A', { ctrlKey: true }), false), selectAll)
  })

  it('leaves NOTREcode its command menu and the browser its tabs, and lets the field take a paste', () => {
    for (const key of ['k', 't', 'w', 'Tab']) assert.strictEqual(PageInput.keyMeaning(typed(key, { ctrlKey: true }), false)._tag, 'leave', key)
    assert.strictEqual(PageInput.keyMeaning(typed('v', { ctrlKey: true }), false)._tag, 'write')
    assert.strictEqual(PageInput.keyMeaning(typed('Dead'), false)._tag, 'write')
  })

  it('sends the character AltGr or Option writes, not a shortcut', () => {
    const at: KeyMeaning = { _tag: 'send', events: [{ _tag: 'Text', text: '@' }] }
    assert.deepStrictEqual(PageInput.keyMeaning(typed('@', { ctrlKey: true, altKey: true, altGraph: true }), false), at)
    assert.deepStrictEqual(PageInput.keyMeaning(typed('@', { altKey: true }), true), at)
  })
})

describe('text a keyboard writes in the field', () => {
  it('is the rewrite of the word a suggestion completes', () => {
    assert.deepStrictEqual(PageInput.writtenEvents('helo', 'hello\nyou'), [
      { _tag: 'KeyDown', key: 'Backspace' },
      { _tag: 'KeyUp', key: 'Backspace' },
      { _tag: 'Text', text: 'lo' },
      { _tag: 'KeyDown', key: 'Enter' },
      { _tag: 'KeyUp', key: 'Enter' },
      { _tag: 'Text', text: 'you' },
    ])
  })
})

describe('events that wait for a call', () => {
  it('keep the last of the moves in a row and add up the wheel, around the presses between them', () => {
    const press = { _tag: 'Down', x: 2, y: 2, button: 'left', clicks: 1 } as const
    assert.deepStrictEqual(
      PageInput.calls([
        { _tag: 'Move', x: 1, y: 1 },
        { _tag: 'Move', x: 2, y: 2 },
        press,
        { _tag: 'Move', x: 3, y: 3 },
        { _tag: 'Wheel', x: 3, y: 3, dx: 0, dy: 10 },
        { _tag: 'Wheel', x: 4, y: 4, dx: 1, dy: 20 },
      ]),
      [[{ _tag: 'Move', x: 2, y: 2 }, press, { _tag: 'Move', x: 3, y: 3 }, { _tag: 'Wheel', x: 4, y: 4, dx: 1, dy: 30 }]],
    )
  })

  it('go in calls of 64 at most', () => {
    const keys = Array.from({ length: 65 }, () => ({ _tag: 'KeyDown', key: 'a' }) as const)
    assert.deepStrictEqual(
      PageInput.calls(keys).map(call => call.length),
      [64, 1],
    )
  })
})
