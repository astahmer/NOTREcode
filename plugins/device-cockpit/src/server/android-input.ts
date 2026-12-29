/* oxlint-disable antislop/no-export-bag -- the Android key map, text splitter and input translator are the one pure input seam the Android platform and its tests import; a namespace class would only wrap them. */
import { Match } from 'effect'
import type { LiveInputEvent } from '../domain/device-input.ts'

const ANDROID_TEXT_CHUNK_MAX_BYTES = 300
const ANDROID_TEXT_MAX_CHUNKS = 64

const textEncoder = new TextEncoder()

interface NamedKeycodes {
  readonly [key: string]: number | undefined
}

const namedKeycodes: NamedKeycodes = {
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Tab: 61,
  Enter: 66,
  Backspace: 67,
  Delete: 112,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
}

const isSinglePrintable = (key: string): boolean => {
  const point = key.codePointAt(0)
  if (point === undefined) {
    return false
  }
  const expectedLength = point > 0xff_ff ? 2 : 1
  return key.length === expectedLength && point >= 0x20 && point !== 0x7f
}

export const androidKeycodeFor = (code: string, key: string): number | 'back' | null => {
  if (code === 'Escape' || key === 'Escape') {
    return 'back'
  }
  const byKey = namedKeycodes[key]
  if (byKey !== undefined) {
    return byKey
  }
  if (isSinglePrintable(key)) {
    return null
  }
  const byCode = namedKeycodes[code]
  return byCode ?? null
}

export const splitAndroidText = (text: string): ReadonlyArray<string> => {
  if (text === '') {
    return []
  }
  const chunks: Array<string> = []
  let current = ''
  let currentBytes = 0
  for (const character of text) {
    if (chunks.length >= ANDROID_TEXT_MAX_CHUNKS) {
      break
    }
    const bytes = textEncoder.encode(character).length
    if (currentBytes + bytes > ANDROID_TEXT_CHUNK_MAX_BYTES) {
      if (current !== '') {
        chunks.push(current)
      }
      current = ''
      currentBytes = 0
      if (chunks.length >= ANDROID_TEXT_MAX_CHUNKS) {
        break
      }
    }
    current += character
    currentBytes += bytes
  }
  if (current !== '' && chunks.length < ANDROID_TEXT_MAX_CHUNKS) {
    chunks.push(current)
  }
  return chunks
}

type AndroidInputPayload = Readonly<Record<string, string | number | boolean>>

export type AndroidInputMessage =
  | { readonly kind: 'pointer'; readonly action: 'down' | 'move' | 'up'; readonly payload: AndroidInputPayload }
  | { readonly kind: 'key' | 'text' | 'button'; readonly payload: AndroidInputPayload }

interface AndroidInputTranslation {
  readonly messages: ReadonlyArray<AndroidInputMessage>
  readonly rotate: boolean
}

export const translateAndroidInputEvents = (events: ReadonlyArray<LiveInputEvent>): AndroidInputTranslation => {
  const messages: Array<AndroidInputMessage> = []
  let rotate = false
  for (const event of events) {
    Match.valueTags(event, {
      pointer: event => {
        const action = event.action === 'begin' ? 'down' : event.action === 'move' ? 'move' : 'up'
        messages.push({ kind: 'pointer', action, payload: { type: 'touch', action, x: event.x, y: event.y } })
      },
      key: event => {
        if (event.action !== 'down') {
          return
        }
        const keycode = androidKeycodeFor(event.code, event.key)
        if (keycode === 'back') {
          messages.push({ kind: 'key', payload: { type: 'back' } })
          return
        }
        if (keycode !== null) {
          messages.push({ kind: 'key', payload: { type: 'key', keycode } })
          return
        }
        if (!event.modifiers.meta && !event.modifiers.ctrl && isSinglePrintable(event.key)) {
          messages.push({ kind: 'key', payload: { type: 'text', text: event.key } })
        }
      },
      text: event => {
        for (const chunk of splitAndroidText(event.text)) {
          messages.push({ kind: 'text', payload: { type: 'text', text: chunk } })
        }
      },
      button: event => {
        messages.push({ kind: 'button', payload: { type: event.button } })
      },
      rotate: () => {
        rotate = true
      },
    })
  }
  return { messages, rotate }
}
