/**
 * A key press read as a chord in the web keymap's grammar, with no dependency so the page's first chunk (the shell's key
 * listener) and a settings view that records a new key read a press the same way.
 */

/** The fields of a keyboard event a chord is read from: the physical key and the modifiers held. */
export interface KeyPress {
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly code: string
}

const namedKeys = new Map([
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Comma', ','],
  ['Period', '.'],
  ['Slash', '/'],
  ['Minus', '-'],
  ['Equal', '='],
  ['Enter', 'Enter'],
  ['NumpadEnter', 'Enter'],
])

/** The key a physical code names in the grammar: a letter, a digit, Enter or a punctuation mark a page binds. */
const keyNameOf = (code: string): string | undefined => {
  const letter = /^Key([A-Z])$/u.exec(code)?.[1]
  if (letter !== undefined) return letter
  const digit = /^Digit([0-9])$/u.exec(code)?.[1]
  if (digit !== undefined) return digit
  return namedKeys.get(code)
}

/**
 * A press as a chord (`Mod+Shift+D`, `Mod+[`, `Alt+1`), read from the physical key so Alt on a Mac (which types `∂` for D)
 * still names D. Undefined for a key the grammar does not name, and for a press with neither Mod nor Alt unless `bare`
 * asks for that too (`C`, `Shift+C`).
 */
export const webChordOfPress = (event: KeyPress, options: { readonly bare?: boolean } = {}): string | undefined => {
  const key = keyNameOf(event.code)
  const mod = event.metaKey || event.ctrlKey
  if (key === undefined || (!mod && !event.altKey && options.bare !== true)) return undefined
  return [mod ? 'Mod' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', key].filter(part => part !== '').join('+')
}

const shiftedKeys = new Map([
  ['!', '1'],
  ['@', '2'],
  ['#', '3'],
  ['$', '4'],
  ['%', '5'],
  ['^', '6'],
  ['&', '7'],
  ['*', '8'],
  ['(', '9'],
  [')', '0'],
  ['{', '['],
  ['}', ']'],
  ['<', ','],
  ['>', '.'],
  ['?', '/'],
  ['_', '-'],
  ['+', '='],
])

const codeOfKey = (key: string): string => {
  const plain = shiftedKeys.get(key) ?? key
  if (/^[a-z]$/iu.test(plain)) return `Key${plain.toUpperCase()}`
  if (/^[0-9]$/u.test(plain)) return `Digit${plain}`
  return [...namedKeys].find(([, name]) => name === plain)?.[0] ?? ''
}

/**
 * A press read from the key it typed rather than its physical key (a view's keydown payload has no `code`): the US
 * shifted marks read as their own key (`!` is 1, `{` is `[`), so Mod+Shift+1 records as such. Bare keys included.
 */
export const webChordOfTypedKey = (press: {
  readonly key: string
  readonly shift: boolean
  readonly ctrl: boolean
  readonly alt: boolean
  readonly meta: boolean
}): string | undefined =>
  webChordOfPress({ metaKey: press.meta, ctrlKey: press.ctrl, altKey: press.alt, shiftKey: press.shift, code: codeOfKey(press.key) }, { bare: true })
