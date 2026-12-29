/* oxlint-disable antislop/no-export-bag -- the live keyboard decision helpers are shared by the live runtime, the keyboard view and tests; a namespace class would only add a level between them. */
import { liveInputEventSupportedOn } from './device-input.ts'
import type { KeyModifiers, LiveInputEvent } from './device-input.ts'
import type { DevicePlatform } from './device-values.ts'

const LIVE_PASTE_CHUNK_BYTES = 300
export const LIVE_PASTE_MAX_CHUNKS = 64

export interface LiveKeyInput {
  readonly code: string
  readonly key: string
  readonly meta: boolean
  readonly ctrl: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly repeat?: boolean
}

export interface LiveKeyDecision {
  readonly preventDefault: boolean
  readonly events: ReadonlyArray<LiveInputEvent>
}

const mods = (event: LiveKeyInput): KeyModifiers => ({
  alt: event.alt,
  ctrl: event.ctrl,
  meta: event.meta,
  shift: event.shift,
})

const IOS_HID_CODES: ReadonlySet<string> = new Set([
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(letter => `Key${letter}`),
  'Digit0',
  'Digit1',
  'Digit2',
  'Digit3',
  'Digit4',
  'Digit5',
  'Digit6',
  'Digit7',
  'Digit8',
  'Digit9',
  'Backquote',
  'Minus',
  'Equal',
  'BracketLeft',
  'BracketRight',
  'Backslash',
  'Semicolon',
  'Quote',
  'Comma',
  'Period',
  'Slash',
  'IntlBackslash',
  'Enter',
  'Escape',
  'Backspace',
  'Tab',
  'Space',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'CapsLock',
  'Numpad0',
  'Numpad1',
  'Numpad2',
  'Numpad3',
  'Numpad4',
  'Numpad5',
  'Numpad6',
  'Numpad7',
  'Numpad8',
  'Numpad9',
  'NumpadAdd',
  'NumpadSubtract',
  'NumpadMultiply',
  'NumpadDivide',
  'NumpadDecimal',
  'NumpadEnter',
  'NumpadEqual',
  'NumpadComma',
])

const iosKeyCodeIsMapped = (code: string): boolean => IOS_HID_CODES.has(code)

const ANDROID_KEY_CODES: ReadonlySet<string> = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Tab',
  'Enter',
  'NumpadEnter',
  'Backspace',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

const isDeadKey = (key: string): boolean => key === 'Dead' || key === 'Process'

const isSinglePrintableCharacter = (key: string): boolean => {
  const characters = Array.from(key)
  if (characters.length !== 1) {
    return false
  }
  const codePoint = characters[0]?.codePointAt(0)
  if (codePoint === undefined || codePoint < 0x20 || codePoint === 0x7f) {
    return false
  }
  return true
}

const leaveToBrowser = (): LiveKeyDecision => ({ preventDefault: false, events: [] })
const consumeWithoutEvent = (): LiveKeyDecision => ({ preventDefault: true, events: [] })

export const liveKeyDownDecision = (platform: DevicePlatform, event: LiveKeyInput): LiveKeyDecision => {
  if (isDeadKey(event.key)) {
    return leaveToBrowser()
  }
  if (event.meta && event.code !== 'KeyR') {
    return leaveToBrowser()
  }
  if ((event.ctrl && event.code === 'KeyV') || (event.shift && event.code === 'Insert')) {
    return leaveToBrowser()
  }
  if (platform === 'ios') {
    if (!iosKeyCodeIsMapped(event.code)) {
      return consumeWithoutEvent()
    }
    const keyEvent: LiveInputEvent = { _tag: 'key', action: 'down', code: event.code, key: event.key, modifiers: mods(event) }
    return { preventDefault: true, events: liveInputEventSupportedOn(platform, keyEvent) ? [keyEvent] : [] }
  }
  if (event.code === 'Escape') {
    const buttonEvent: LiveInputEvent = { _tag: 'button', button: 'back' }
    return { preventDefault: true, events: liveInputEventSupportedOn(platform, buttonEvent) ? [buttonEvent] : [] }
  }
  if (ANDROID_KEY_CODES.has(event.code)) {
    const keyEvent: LiveInputEvent = { _tag: 'key', action: 'down', code: event.code, key: event.key, modifiers: mods(event) }
    return { preventDefault: true, events: liveInputEventSupportedOn(platform, keyEvent) ? [keyEvent] : [] }
  }
  if (!event.ctrl && !event.meta && isSinglePrintableCharacter(event.key)) {
    const textEvent: LiveInputEvent = { _tag: 'text', text: event.key }
    return { preventDefault: true, events: liveInputEventSupportedOn(platform, textEvent) ? [textEvent] : [] }
  }
  return consumeWithoutEvent()
}

export const liveKeyUpDecision = (platform: DevicePlatform, event: LiveKeyInput): LiveKeyDecision => {
  if (platform !== 'ios' || !IOS_HID_CODES.has(event.code)) {
    return leaveToBrowser()
  }
  return {
    preventDefault: true,
    events: [{ _tag: 'key', action: 'up', code: event.code, key: event.key, modifiers: mods(event) }],
  }
}

const encoder = new TextEncoder()

const utf8Length = (character: string): number => encoder.encode(character).length

export const splitLiveTextChunks = (text: string): ReadonlyArray<string> => {
  if (text === '') {
    return []
  }
  const chunks: Array<string> = []
  let current = ''
  let currentBytes = 0
  for (const character of text) {
    const bytes = utf8Length(character)
    if (currentBytes + bytes > LIVE_PASTE_CHUNK_BYTES && current !== '') {
      chunks.push(current)
      if (chunks.length >= LIVE_PASTE_MAX_CHUNKS) {
        return chunks
      }
      current = ''
      currentBytes = 0
    }
    current += character
    currentBytes += bytes
  }
  if (current !== '' && chunks.length < LIVE_PASTE_MAX_CHUNKS) {
    chunks.push(current)
  }
  return chunks
}

export const livePasteEvents = (platform: DevicePlatform, text: string): ReadonlyArray<LiveInputEvent> => {
  if (platform === 'ios' || text === '') {
    return []
  }
  return splitLiveTextChunks(text).map(chunk => ({ _tag: 'text', text: chunk }))
}
