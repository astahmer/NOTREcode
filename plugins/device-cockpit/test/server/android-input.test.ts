import { describe, expect, it } from '@effect/vitest'
import { androidKeycodeFor, splitAndroidText, translateAndroidInputEvents } from '../../src/server/android-input.ts'

const modifiers = { alt: false, ctrl: false, meta: false, shift: false }

describe('Android live input translation', () => {
  it('translates touches, buttons and rotate without touching the wire for rotate', () => {
    const translation = translateAndroidInputEvents([
      { _tag: 'pointer', action: 'begin', x: 0.25, y: 0.75 },
      { _tag: 'pointer', action: 'move', x: 0.5, y: 0.5 },
      { _tag: 'pointer', action: 'end', x: 0.5, y: 0.5 },
      { _tag: 'button', button: 'home' },
      { _tag: 'button', button: 'back' },
      { _tag: 'button', button: 'recents' },
      { _tag: 'button', button: 'power' },
      { _tag: 'rotate' },
    ])
    expect(translation.messages.map(message => message.payload)).toEqual([
      { type: 'touch', action: 'down', x: 0.25, y: 0.75 },
      { type: 'touch', action: 'move', x: 0.5, y: 0.5 },
      { type: 'touch', action: 'up', x: 0.5, y: 0.5 },
      { type: 'home' },
      { type: 'back' },
      { type: 'recents' },
      { type: 'power' },
    ])
    expect(translation.rotate).toBe(true)
  })

  it('maps named keys to Android keycodes, Escape to back, printable keys to text and ignores key up', () => {
    expect(androidKeycodeFor('ArrowUp', 'ArrowUp')).toBe(19)
    expect(androidKeycodeFor('ArrowDown', 'ArrowDown')).toBe(20)
    expect(androidKeycodeFor('ArrowLeft', 'ArrowLeft')).toBe(21)
    expect(androidKeycodeFor('ArrowRight', 'ArrowRight')).toBe(22)
    expect(androidKeycodeFor('Tab', 'Tab')).toBe(61)
    expect(androidKeycodeFor('Enter', 'Enter')).toBe(66)
    expect(androidKeycodeFor('Backspace', 'Backspace')).toBe(67)
    expect(androidKeycodeFor('Delete', 'Delete')).toBe(112)
    expect(androidKeycodeFor('Home', 'Home')).toBe(122)
    expect(androidKeycodeFor('End', 'End')).toBe(123)
    expect(androidKeycodeFor('PageUp', 'PageUp')).toBe(92)
    expect(androidKeycodeFor('PageDown', 'PageDown')).toBe(93)
    expect(androidKeycodeFor('Escape', 'Escape')).toBe('back')
    expect(androidKeycodeFor('KeyA', 'a')).toBeNull()
    expect(androidKeycodeFor('KeyA', 'Enter')).toBe(66)
    expect(androidKeycodeFor('Enter', 'a')).toBeNull()

    const translation = translateAndroidInputEvents([
      { _tag: 'key', action: 'down', code: 'Escape', key: 'Escape', modifiers },
      { _tag: 'key', action: 'down', code: 'Enter', key: 'Enter', modifiers },
      { _tag: 'key', action: 'down', code: 'ArrowLeft', key: 'ArrowLeft', modifiers },
      { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers },
      { _tag: 'key', action: 'down', code: 'KeyQ', key: 'a', modifiers },
      { _tag: 'key', action: 'down', code: 'KeyB', key: 'b', modifiers: { ...modifiers, ctrl: true } },
      { _tag: 'key', action: 'down', code: 'KeyC', key: 'c', modifiers: { ...modifiers, meta: true } },
      { _tag: 'key', action: 'down', code: 'KeyD', key: 'D', modifiers: { ...modifiers, shift: true } },
      { _tag: 'key', action: 'up', code: 'Enter', key: 'Enter', modifiers },
      { _tag: 'key', action: 'down', code: 'Unidentified', key: 'Unknown', modifiers },
    ])
    expect(translation.messages.map(message => message.payload)).toEqual([
      { type: 'back' },
      { type: 'key', keycode: 66 },
      { type: 'key', keycode: 21 },
      { type: 'text', text: 'a' },
      { type: 'text', text: 'a' },
      { type: 'text', text: 'D' },
    ])
  })

  it('splits UTF-8 text into chunks of at most 300 bytes and 64 chunks', () => {
    expect(splitAndroidText('')).toEqual([])
    expect(splitAndroidText('hello')).toEqual(['hello'])
    const accented = 'é'.repeat(160)
    const chunks = splitAndroidText(accented)
    expect(chunks.map(chunk => new TextEncoder().encode(chunk).length)).toEqual([300, 20])
    expect(chunks.join('')).toBe(accented)
    const long = 'a'.repeat(19_200)
    const longChunks = splitAndroidText(long)
    expect(longChunks).toHaveLength(64)
    expect(longChunks.every(chunk => new TextEncoder().encode(chunk).length <= 300)).toBe(true)
    expect(longChunks.join('')).toBe(long)
    expect(splitAndroidText('a'.repeat(19_500))).toHaveLength(64)

    const translation = translateAndroidInputEvents([{ _tag: 'text', text: 'line one\nline two' }])
    expect(translation.messages.map(message => message.payload)).toEqual([{ type: 'text', text: 'line one\nline two' }])
  })
})
