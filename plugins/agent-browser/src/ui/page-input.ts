import { merged } from '../input-events.ts'
import type { BrowserInputEvent } from '../protocol.ts'

/**
 * What a person's keys, touches and typed text become on the page of the thread browser. Nothing here touches the DOM:
 * `live-page.ts` listens, and this says what to send.
 */

/** The most events one `browser.input` call carries (`contracts.ts`). */
const callLimit = 64

/** The parts of a `KeyboardEvent` the decision needs. */
export interface TypedKey {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  /** AltGr is down: the key is a character, whatever Control and Alt say (Windows reports both). */
  readonly altGraph: boolean
}

/**
 * - `send`: these events, and the key does nothing else here.
 * - `write`: the text field takes it, and what it writes is sent (a dead key, an input method, a paste).
 * - `leave`: NOTREcode's or the browser's own shortcut.
 */
export type KeyMeaning =
  | { readonly _tag: 'send'; readonly events: ReadonlyArray<BrowserInputEvent>; readonly held?: string }
  | { readonly _tag: 'write' }
  | { readonly _tag: 'leave' }

/** Shortcuts that stay the app's: the command menu, the way out of the page, and what a browser does with its own tabs. */
const appShortcuts = new Set(['k', 'l', 'n', 'q', 'r', 't', 'w', 'Tab'])

/** A key an input method or a dead key has not resolved yet. */
const unresolved = new Set(['Dead', 'Process', 'Unidentified', 'Compose'])

const modifiers = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn'])

/** The server's machine decides which key is the shortcut key there, so the page gets “Control or Meta”. */
const shortcutKey = 'ControlOrMeta'

const isCharacter = (key: string) => [...key].length === 1

const press = (key: string): ReadonlyArray<BrowserInputEvent> => [
  { _tag: 'KeyDown', key },
  { _tag: 'KeyUp', key },
]

/** A key pressed and released with modifiers: a Mac never reports the release of a key pressed with Command. */
const chord = (held: ReadonlyArray<string>, key: string): ReadonlyArray<BrowserInputEvent> => [
  ...held.map(each => ({ _tag: 'KeyDown' as const, key: each })),
  { _tag: 'KeyDown', key },
  { _tag: 'KeyUp', key },
  ...held.toReversed().map(each => ({ _tag: 'KeyUp' as const, key: each })),
]

/** What the live page sends for what a person did. */
export class PageInput {
  static keyMeaning(typed: TypedKey, mac: boolean): KeyMeaning {
    const { key } = typed
    if (unresolved.has(key)) return { _tag: 'write' }
    if (key === 'Shift') return { _tag: 'send', events: [{ _tag: 'KeyDown', key }], held: key }
    // The other modifiers go with the key they change, so one released outside the page never stays down in it.
    if (modifiers.has(key)) return { _tag: 'leave' }

    const shortcut = !typed.altGraph && (mac ? typed.metaKey : typed.ctrlKey)
    if (shortcut) {
      const letter = isCharacter(key) ? key.toLowerCase() : key
      if (letter === 'v') return { _tag: 'write' }
      if (appShortcuts.has(letter)) return { _tag: 'leave' }
      return { _tag: 'send', events: chord([shortcutKey], letter) }
    }
    // Option on a Mac and AltGr elsewhere write another character: the character is what the page gets.
    if (isCharacter(key) && (typed.altGraph || (mac && typed.altKey))) return { _tag: 'send', events: [{ _tag: 'Text', text: key }] }
    const others = [...(typed.altKey && !mac ? ['Alt'] : []), ...(mac && typed.ctrlKey ? ['Control'] : [])]
    if (others.length > 0) return { _tag: 'send', events: chord(others, key) }

    return { _tag: 'send', events: [{ _tag: 'KeyDown', key }], held: key }
  }

  /**
   * What a phone's keyboard or an input method changed in the text field, as Backspaces and text: a suggestion rewrites
   * the word it completes, so the page gets the same rewrite.
   */
  static writtenEvents(before: string, after: string): ReadonlyArray<BrowserInputEvent> {
    const [old, now] = [[...before], [...after]]
    let same = 0
    while (same < old.length && same < now.length && old[same] === now[same]) same += 1
    const erased = Array.from({ length: old.length - same }, () => press('Backspace')).flat()
    const written = now
      .slice(same)
      .join('')
      .split('\n')
      .flatMap((line, index): ReadonlyArray<BrowserInputEvent> => [
        ...(index === 0 ? [] : press('Enter')),
        ...(line === '' ? [] : [{ _tag: 'Text' as const, text: line }]),
      ])

    return [...erased, ...written]
  }

  /** The events that wait, as the calls to make now. */
  static calls(waiting: ReadonlyArray<BrowserInputEvent>): ReadonlyArray<ReadonlyArray<BrowserInputEvent>> {
    const kept = merged(waiting)

    return Array.from({ length: Math.ceil(kept.length / callLimit) }, (_, call) => kept.slice(call * callLimit, (call + 1) * callLimit))
  }
}
