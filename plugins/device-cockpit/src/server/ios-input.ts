/* oxlint-disable antislop/no-export-bag -- the iOS keyboard layout and input translation helpers are the one input seam the iOS platform and its tests import by name; a namespace class would only wrap them. */
import { Match } from 'effect'
import type { LiveInputEvent } from '../domain/device-input.ts'
import type { DeviceOrientation } from '../domain/device-values.ts'
import { frenchDeadKeyLayout, frenchLayout } from './ios-french-layout.ts'
import type { FrenchLayoutKey } from './ios-french-layout.ts'
import { taggedMessage } from './ios-protocol.ts'

export type IosKeyboardLayout = 'positions' | 'french'

interface Lookup<Value> {
  readonly [key: string]: Value | undefined
}

export const parseIosDefaultsStringList = (raw: string): ReadonlyArray<string> => {
  const values: Array<string> = []
  let index = 0
  while (index < raw.length) {
    const character = raw[index] ?? ''
    if (character === '"') {
      let value = ''
      index += 1
      while (index < raw.length) {
        const inner = raw[index] ?? ''
        if (inner === '\\' && index + 1 < raw.length) {
          value += raw[index + 1] ?? ''
          index += 2
          continue
        }
        index += 1
        if (inner === '"') {
          break
        }
        value += inner
      }
      values.push(value)
      continue
    }
    if (character === ',' || character === '(' || character === ')' || /\s/u.test(character)) {
      index += 1
      continue
    }
    // oxlint-disable-next-line antislop/no-passthrough-variable -- start snapshots index before the scan advances it
    const start = index
    while (index < raw.length) {
      const next = raw[index] ?? ''
      if (next === ',' || next === '(' || next === ')' || /\s/u.test(next)) {
        break
      }
      index += 1
    }
    const value = raw.slice(start, index)
    if (value !== '') {
      values.push(value)
    }
  }
  return values
}

const firstKeyboardIsFrench = (entry: string): boolean => {
  const atIndex = entry.indexOf('@')
  const hasAttributes = atIndex >= 0
  const locale = hasAttributes ? entry.slice(0, atIndex).trim() : entry.includes('=') ? '' : entry.trim()
  const attributes = hasAttributes ? entry.slice(atIndex + 1) : entry.includes('=') ? entry : ''
  let hardware: string | null = null
  let software: string | null = null
  for (const part of attributes.split(';')) {
    const equals = part.indexOf('=')
    if (equals < 0) {
      continue
    }
    const name = part.slice(0, equals).trim()
    const value = part.slice(equals + 1).trim()
    if (name === 'hw') {
      hardware = value
    }
    if (name === 'sw') {
      software = value
    }
  }
  const effectiveHardware = hardware ?? 'Automatic'
  if (effectiveHardware === 'French') {
    return true
  }
  if (effectiveHardware !== 'Automatic') {
    return false
  }
  const frenchLocale = locale === 'fr_FR' || locale === 'fr-FR'
  if (software === 'AZERTY-French') {
    return true
  }
  if (software === 'AZERTY') {
    return frenchLocale
  }
  if (software !== null) {
    return false
  }
  return frenchLocale
}

export const iosKeyboardLayoutFromDefaults = (keyboardsRaw: string | null, languagesRaw: string | null): IosKeyboardLayout => {
  const keyboards = keyboardsRaw === null ? [] : parseIosDefaultsStringList(keyboardsRaw)
  const firstKeyboard = keyboards[0]
  if (firstKeyboard !== undefined) {
    return firstKeyboardIsFrench(firstKeyboard) ? 'french' : 'positions'
  }
  const languages = languagesRaw === null ? [] : parseIosDefaultsStringList(languagesRaw)
  const firstLanguage = languages[0]
  return firstLanguage === 'fr-FR' || firstLanguage === 'fr' ? 'french' : 'positions'
}

const codeUsages: Lookup<number> = {
  Enter: 0x28,
  Escape: 0x29,
  Backspace: 0x2a,
  Tab: 0x2b,
  Space: 0x2c,
  Minus: 0x2d,
  Equal: 0x2e,
  BracketLeft: 0x2f,
  BracketRight: 0x30,
  Backslash: 0x31,
  Semicolon: 0x33,
  Quote: 0x34,
  Backquote: 0x35,
  Comma: 0x36,
  Period: 0x37,
  Slash: 0x38,
  CapsLock: 0x39,
  F1: 0x3a,
  F2: 0x3b,
  F3: 0x3c,
  F4: 0x3d,
  F5: 0x3e,
  F6: 0x3f,
  F7: 0x40,
  F8: 0x41,
  F9: 0x42,
  F10: 0x43,
  F11: 0x44,
  F12: 0x45,
  PrintScreen: 0x46,
  ScrollLock: 0x47,
  Pause: 0x48,
  Insert: 0x49,
  Home: 0x4a,
  PageUp: 0x4b,
  Delete: 0x4c,
  End: 0x4d,
  PageDown: 0x4e,
  ArrowRight: 0x4f,
  ArrowLeft: 0x50,
  ArrowDown: 0x51,
  ArrowUp: 0x52,
  NumLock: 0x53,
  NumpadDivide: 0x54,
  NumpadMultiply: 0x55,
  NumpadSubtract: 0x56,
  NumpadAdd: 0x57,
  NumpadEnter: 0x58,
  Numpad1: 0x59,
  Numpad2: 0x5a,
  Numpad3: 0x5b,
  Numpad4: 0x5c,
  Numpad5: 0x5d,
  Numpad6: 0x5e,
  Numpad7: 0x5f,
  Numpad8: 0x60,
  Numpad9: 0x61,
  Numpad0: 0x62,
  NumpadDecimal: 0x63,
  NumpadEqual: 0x67,
  ShiftLeft: 0xe1,
  ShiftRight: 0xe5,
  ControlLeft: 0xe0,
  ControlRight: 0xe4,
  AltLeft: 0xe2,
  AltRight: 0xe6,
  MetaLeft: 0xe3,
  MetaRight: 0xe7,
}

const charUsages: Lookup<number> = {
  '\n': 0x28,
  '\r': 0x28,
  '\t': 0x2b,
  ' ': 0x2c,
  '-': 0x2d,
  '=': 0x2e,
  '[': 0x2f,
  ']': 0x30,
  '\\': 0x31,
  ';': 0x33,
  "'": 0x34,
  '`': 0x35,
  ',': 0x36,
  '.': 0x37,
  '/': 0x38,
}

const SHIFT_USAGES: ReadonlyArray<number> = [0xe1, 0xe5]
const OPTION_USAGES: ReadonlyArray<number> = [0xe2, 0xe6]
const SHIFT_LEFT = 0xe1
const OPTION_LEFT = 0xe2

const FRENCH_CHARACTER_CODES: ReadonlySet<string> = new Set([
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
])

const isFrenchCharacterCode = (code: string): boolean => /^Key[A-Z]$/u.test(code) || /^Digit[0-9]$/u.test(code) || FRENCH_CHARACTER_CODES.has(code)

const isFrenchPrintableUsage = (usage: number): boolean => (usage >= 0x04 && usage <= 0x38) || usage === 0x64

const SPACE_KEY: FrenchLayoutKey = { usage: 0x2c, shift: false, option: false }

const FRENCH_DEAD_KEY_MARKS: Lookup<string> = {
  '\u0302': '^',
  '\u0308': '¨',
  '\u0303': '~',
  '\u0300': '`',
  '\u0301': '´',
}

const isFrenchTableEvent = (event: Extract<LiveInputEvent, { readonly _tag: 'key' }>): boolean =>
  isFrenchCharacterCode(event.code) || (event.code === 'Space' && event.key.length === 1 && event.key !== ' ')

const composedFrenchLetter = (key: string): { readonly dead: FrenchLayoutKey; readonly base: FrenchLayoutKey } | null => {
  const parts = Array.from(key.normalize('NFD'))
  if (parts.length !== 2) {
    return null
  }
  const baseCharacter = parts[0]
  const mark = parts[1]
  if (baseCharacter === undefined || mark === undefined) {
    return null
  }
  const deadCharacter = FRENCH_DEAD_KEY_MARKS[mark]
  if (deadCharacter === undefined) {
    return null
  }
  const dead = frenchDeadKeyLayout[deadCharacter]
  const base = frenchLayout[baseCharacter]
  if (dead === undefined || base === undefined) {
    return null
  }
  return { dead, base }
}

const heldUsageOf = (pressedUsages: ReadonlySet<number>, usages: ReadonlyArray<number>): boolean => usages.some(usage => pressedUsages.has(usage))

const modifiersNeedChange = (pressedUsages: ReadonlySet<number>, required: { readonly shift: boolean; readonly option: boolean }): boolean =>
  required.shift !== heldUsageOf(pressedUsages, SHIFT_USAGES) || required.option !== heldUsageOf(pressedUsages, OPTION_USAGES)

const applyRequiredModifiers = (
  pressedUsages: Set<number>,
  messages: Array<Uint8Array>,
  required: { readonly shift: boolean; readonly option: boolean },
): (() => void) => {
  const added: Array<number> = []
  const released: Array<number> = []
  const release = (usages: ReadonlyArray<number>): void => {
    for (const usage of usages) {
      if (!pressedUsages.has(usage)) {
        continue
      }
      messages.push(taggedMessage(6, { type: 'up', usage }))
      pressedUsages.delete(usage)
      released.push(usage)
    }
  }
  const press = (usage: number): void => {
    if (pressedUsages.has(usage)) {
      return
    }
    messages.push(taggedMessage(6, { type: 'down', usage }))
    pressedUsages.add(usage)
    added.push(usage)
  }
  if (required.shift) {
    if (!SHIFT_USAGES.some(usage => pressedUsages.has(usage))) {
      press(SHIFT_LEFT)
    }
  } else {
    release(SHIFT_USAGES)
  }
  if (required.option) {
    if (!OPTION_USAGES.some(usage => pressedUsages.has(usage))) {
      press(OPTION_LEFT)
    }
  } else {
    release(OPTION_USAGES)
  }
  return () => {
    for (const usage of [...added].reverse()) {
      messages.push(taggedMessage(6, { type: 'up', usage }))
      pressedUsages.delete(usage)
    }
    for (const usage of [...released].reverse()) {
      messages.push(taggedMessage(6, { type: 'down', usage }))
      pressedUsages.add(usage)
    }
  }
}

const sendRawFrenchTap = (pressedUsages: Set<number>, messages: Array<Uint8Array>, entry: FrenchLayoutKey): void => {
  const restore = applyRequiredModifiers(pressedUsages, messages, { shift: entry.shift, option: entry.option })
  messages.push(taggedMessage(6, { type: 'down', usage: entry.usage }), taggedMessage(6, { type: 'up', usage: entry.usage }))
  restore()
}

type FrenchKeyDownPayload =
  | { readonly type: 'down'; readonly usage: number; readonly key: string; readonly shifted: true }
  | { readonly type: 'down'; readonly usage: number; readonly key: string }
  | { readonly type: 'down'; readonly usage: number; readonly shifted: true }
  | { readonly type: 'down'; readonly usage: number }

const frenchKeyDownPayload = (key: string, entry: FrenchLayoutKey): FrenchKeyDownPayload => {
  const printable = isFrenchPrintableUsage(entry.usage)
  if (printable && key.length === 1) {
    return entry.shift ? { type: 'down', usage: entry.usage, key, shifted: true } : { type: 'down', usage: entry.usage, key }
  }
  return entry.shift ? { type: 'down', usage: entry.usage, shifted: true } : { type: 'down', usage: entry.usage }
}

export const hidUsageOf = (code: string, key: string): number | null => {
  if (/^Key[A-Z]$/u.test(code)) {
    return 0x04 + code.charCodeAt(3) - 65
  }
  if (/^Digit[1-9]$/u.test(code)) {
    return 0x1e + Number(code.slice(5)) - 1
  }
  if (code === 'Digit0') {
    return 0x27
  }
  const byCode = codeUsages[code]
  if (byCode !== undefined) {
    return byCode
  }
  if (key.length === 1) {
    const lower = key.toLowerCase()
    if (lower >= 'a' && lower <= 'z') {
      return 0x04 + lower.charCodeAt(0) - 97
    }
    if (lower >= '1' && lower <= '9') {
      return 0x1e + Number(lower) - 1
    }
    if (lower === '0') {
      return 0x27
    }
    const byChar = charUsages[lower]
    if (byChar !== undefined) {
      return byChar
    }
  }
  return null
}

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value))

interface ShownPoint {
  readonly x: number
  readonly y: number
}

export const transformShownPoint = (orientation: DeviceOrientation, x: number, y: number): ShownPoint => {
  const shownX = clampUnit(x)
  const shownY = clampUnit(y)
  switch (orientation) {
    case 'portrait':
      return { x: shownX, y: shownY }
    case 'landscape_left':
      return { x: shownY, y: 1 - shownX }
    case 'landscape_right':
      return { x: 1 - shownY, y: shownX }
    case 'portrait_upside_down':
      return { x: 1 - shownX, y: 1 - shownY }
  }
}

export const edgeForOrientation = (orientation: DeviceOrientation): number => {
  switch (orientation) {
    case 'portrait':
      return 3
    case 'portrait_upside_down':
      return 2
    case 'landscape_left':
      return 4
    case 'landscape_right':
      return 1
  }
}

const EDGE_START_Y = 0.98

const rotationOrder: ReadonlyArray<DeviceOrientation> = ['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right']

export const nextRequestedOrientation = (current: DeviceOrientation): DeviceOrientation => {
  const index = rotationOrder.indexOf(current)
  return rotationOrder[(index + 1) % rotationOrder.length] ?? 'portrait'
}

interface PendingBottomTouch {
  readonly x: number
  readonly y: number
}

export interface IosInputState {
  readonly pressedUsages: ReadonlySet<number>
  readonly pressedKeyUsages: ReadonlyMap<string, number>
  readonly pendingBottom: PendingBottomTouch | null
  readonly pointerActive: boolean
  readonly edgeActive: boolean
  readonly requestedOrientation: DeviceOrientation | null
}

export const initialIosInputState = (): IosInputState => ({
  pressedUsages: new Set(),
  pressedKeyUsages: new Map(),
  pendingBottom: null,
  pointerActive: false,
  edgeActive: false,
  requestedOrientation: null,
})

export type IosButtonUnavailable = 'back' | 'recents' | 'power'

export type IosInputTranslation =
  | { readonly ok: true; readonly messages: ReadonlyArray<Uint8Array>; readonly state: IosInputState }
  | { readonly ok: false; readonly unavailable: IosButtonUnavailable }

const pointerMessage = (type: 'begin' | 'move' | 'end', orientation: DeviceOrientation, x: number, y: number, edge: number | null): Uint8Array => {
  const point = transformShownPoint(orientation, x, y)
  return taggedMessage(3, edge === null ? { type, x: point.x, y: point.y } : { type, x: point.x, y: point.y, edge })
}

export const translateIosInputEvents = (
  state: IosInputState,
  events: ReadonlyArray<LiveInputEvent>,
  orientation: DeviceOrientation,
  layout: IosKeyboardLayout = 'positions',
): IosInputTranslation => {
  const messages: Array<Uint8Array> = []
  const pressedUsages = new Set(state.pressedUsages)
  const pressedKeyUsages = new Map(state.pressedKeyUsages)
  let pendingBottom = state.pendingBottom
  let pointerActive = state.pointerActive
  let edgeActive = state.edgeActive
  let requestedOrientation = state.requestedOrientation
  const edge = edgeForOrientation(orientation)
  for (const event of events) {
    const refused = Match.valueTags(event, {
      pointer: event => {
        if (event.action === 'begin') {
          if (event.y >= EDGE_START_Y) {
            pendingBottom = { x: event.x, y: event.y }
            pointerActive = false
            edgeActive = false
          } else {
            pendingBottom = null
            pointerActive = true
            edgeActive = false
            messages.push(pointerMessage('begin', orientation, event.x, event.y, null))
          }
          return null
        }
        if (event.action === 'move') {
          if (pendingBottom !== null) {
            const movedUp = event.y < pendingBottom.y
            pointerActive = true
            edgeActive = movedUp
            messages.push(
              pointerMessage('begin', orientation, pendingBottom.x, pendingBottom.y, movedUp ? edge : null),
              pointerMessage('move', orientation, event.x, event.y, movedUp ? edge : null),
            )
            pendingBottom = null
            return null
          }
          if (pointerActive) {
            messages.push(pointerMessage('move', orientation, event.x, event.y, edgeActive ? edge : null))
          }
          return null
        }
        if (pendingBottom !== null) {
          pointerActive = false
          edgeActive = false
          messages.push(
            pointerMessage('begin', orientation, pendingBottom.x, pendingBottom.y, null),
            pointerMessage('end', orientation, pendingBottom.x, pendingBottom.y, null),
          )
          pendingBottom = null
          return null
        }
        if (pointerActive) {
          messages.push(pointerMessage('end', orientation, event.x, event.y, edgeActive ? edge : null))
          pointerActive = false
          edgeActive = false
        }
        return null
      },
      key: event => {
        if (event.action === 'up') {
          const sentUsage = pressedKeyUsages.get(event.code)
          if (sentUsage !== undefined) {
            pressedKeyUsages.delete(event.code)
            if (pressedUsages.has(sentUsage)) {
              messages.push(taggedMessage(6, { type: 'up', usage: sentUsage }))
              pressedUsages.delete(sentUsage)
            }
            return null
          }
        }
        const normalizedKey = event.code === 'Space' && event.key === '\u00a0' ? ' ' : event.key
        const frenchTableEvent = layout === 'french' && isFrenchTableEvent(event)
        const directKey = frenchTableEvent ? (frenchLayout[normalizedKey] ?? (normalizedKey === ' ' ? SPACE_KEY : undefined)) : undefined
        const deadKey = frenchTableEvent && directKey === undefined ? frenchDeadKeyLayout[normalizedKey] : undefined
        const frenchKey = directKey ?? deadKey
        const positionalUsage = hidUsageOf(event.code, event.key)
        if (frenchTableEvent && frenchKey === undefined) {
          if (event.action === 'down') {
            const composed = composedFrenchLetter(event.key)
            if (composed !== null) {
              const previous = pressedKeyUsages.get(event.code)
              if (previous !== undefined) {
                if (pressedUsages.has(previous)) {
                  messages.push(taggedMessage(6, { type: 'up', usage: previous }))
                }
                pressedUsages.delete(previous)
                pressedKeyUsages.delete(event.code)
              }
              sendRawFrenchTap(pressedUsages, messages, composed.dead)
              sendRawFrenchTap(pressedUsages, messages, composed.base)
            }
          }
          return null
        }
        if (frenchKey === undefined && positionalUsage === null) {
          return null
        }
        if (event.action === 'down') {
          if (frenchKey !== undefined) {
            const usage = frenchKey.usage
            if (event.modifiers.meta) {
              const commandUsage = 0xe3
              const commandHeld = pressedUsages.has(commandUsage)
              if (!commandHeld) {
                messages.push(taggedMessage(6, { type: 'down', usage: commandUsage }))
              }
              if (pressedUsages.has(usage)) {
                messages.push(taggedMessage(6, { type: 'up', usage }))
              }
              messages.push(
                taggedMessage(6, event.modifiers.shift ? { type: 'down', usage, shifted: true } : { type: 'down', usage }),
                taggedMessage(6, { type: 'up', usage }),
              )
              if (!commandHeld) {
                messages.push(taggedMessage(6, { type: 'up', usage: commandUsage }))
              }
              pressedUsages.delete(usage)
              pressedKeyUsages.delete(event.code)
              return null
            }
            const previous = pressedKeyUsages.get(event.code)
            if (previous !== undefined) {
              if (pressedUsages.has(previous)) {
                messages.push(taggedMessage(6, { type: 'up', usage: previous }))
                pressedUsages.delete(previous)
              }
              pressedKeyUsages.delete(event.code)
            } else if (pressedUsages.has(usage)) {
              messages.push(taggedMessage(6, { type: 'up', usage }))
              pressedUsages.delete(usage)
            }
            if (event.modifiers.ctrl) {
              const printable = isFrenchPrintableUsage(usage)
              const payload =
                printable && normalizedKey.length === 1
                  ? event.modifiers.shift
                    ? { type: 'down' as const, usage, key: normalizedKey, shifted: true }
                    : { type: 'down' as const, usage, key: normalizedKey }
                  : event.modifiers.shift
                    ? { type: 'down' as const, usage, shifted: true }
                    : { type: 'down' as const, usage }
              messages.push(taggedMessage(6, payload))
              pressedUsages.add(usage)
              pressedKeyUsages.set(event.code, usage)
              return null
            }
            if (deadKey !== undefined) {
              if (pressedUsages.has(0x2c)) {
                messages.push(taggedMessage(6, { type: 'up', usage: 0x2c }))
                pressedUsages.delete(0x2c)
              }
              for (const [code, sent] of pressedKeyUsages) {
                if (sent === 0x2c) {
                  pressedKeyUsages.delete(code)
                }
              }
              sendRawFrenchTap(pressedUsages, messages, deadKey)
              const spaceRestore = applyRequiredModifiers(pressedUsages, messages, { shift: false, option: false })
              messages.push(taggedMessage(6, { type: 'down', usage: 0x2c }), taggedMessage(6, { type: 'up', usage: 0x2c }))
              spaceRestore()
              return null
            }
            if (modifiersNeedChange(pressedUsages, { shift: frenchKey.shift, option: frenchKey.option })) {
              const restore = applyRequiredModifiers(pressedUsages, messages, { shift: frenchKey.shift, option: frenchKey.option })
              messages.push(taggedMessage(6, frenchKeyDownPayload(normalizedKey, frenchKey)), taggedMessage(6, { type: 'up', usage }))
              restore()
            } else {
              messages.push(taggedMessage(6, frenchKeyDownPayload(normalizedKey, frenchKey)))
              pressedUsages.add(usage)
              pressedKeyUsages.set(event.code, usage)
            }
            return null
          }
          if (positionalUsage === null) {
            return null
          }
          if (event.modifiers.meta) {
            const commandUsage = 0xe3
            const commandHeld = pressedUsages.has(commandUsage)
            if (!commandHeld) {
              messages.push(taggedMessage(6, { type: 'down', usage: commandUsage }))
            }
            if (pressedUsages.has(positionalUsage)) {
              messages.push(taggedMessage(6, { type: 'up', usage: positionalUsage }))
            }
            messages.push(
              taggedMessage(6, event.modifiers.shift ? { type: 'down', usage: positionalUsage, shifted: true } : { type: 'down', usage: positionalUsage }),
              taggedMessage(6, { type: 'up', usage: positionalUsage }),
            )
            if (!commandHeld) {
              messages.push(taggedMessage(6, { type: 'up', usage: commandUsage }))
            }
            pressedUsages.delete(positionalUsage)
            pressedKeyUsages.delete(event.code)
            return null
          }
          const previous = pressedKeyUsages.get(event.code)
          if (previous !== undefined) {
            if (pressedUsages.has(previous)) {
              messages.push(taggedMessage(6, { type: 'up', usage: previous }))
            }
            pressedUsages.delete(previous)
            pressedKeyUsages.delete(event.code)
          } else if (pressedUsages.has(positionalUsage)) {
            messages.push(taggedMessage(6, { type: 'up', usage: positionalUsage }))
          }
          const printable = positionalUsage >= 0x04 && positionalUsage <= 0x38
          const payload =
            printable && event.key.length === 1
              ? event.modifiers.shift
                ? { type: 'down' as const, usage: positionalUsage, key: event.key, shifted: true }
                : { type: 'down' as const, usage: positionalUsage, key: event.key }
              : printable && event.modifiers.shift
                ? { type: 'down' as const, usage: positionalUsage, shifted: true }
                : { type: 'down' as const, usage: positionalUsage }
          messages.push(taggedMessage(6, payload))
          pressedUsages.add(positionalUsage)
          pressedKeyUsages.set(event.code, positionalUsage)
        } else {
          if (frenchTableEvent || positionalUsage === null || !pressedUsages.has(positionalUsage)) {
            return null
          }
          messages.push(taggedMessage(6, { type: 'up', usage: positionalUsage }))
          pressedUsages.delete(positionalUsage)
        }
        return null
      },
      text: () => null,
      button: event => {
        if (event.button === 'home') {
          messages.push(taggedMessage(4, { button: 'home' }))
          return null
        }
        return { ok: false as const, unavailable: event.button }
      },
      rotate: () => {
        const target = nextRequestedOrientation(requestedOrientation ?? orientation)
        requestedOrientation = target
        messages.push(taggedMessage(7, { orientation: target }))
        return null
      },
    })
    if (refused !== null) {
      return refused
    }
  }
  return {
    ok: true,
    messages,
    state: { pressedUsages, pressedKeyUsages, pendingBottom, pointerActive, edgeActive, requestedOrientation },
  }
}
