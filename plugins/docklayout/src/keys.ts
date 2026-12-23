import type { KeyCommand, LayoutMessage } from './ui/model.ts'

/** Modifier state, as a keyboard event carries it. */
export interface Modifiers {
  readonly shiftKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly metaKey: boolean
}

/** The keyboard commands, as data the palette and the help sheet can list. All use Ctrl+Alt so typing never triggers one. */
export const keyBindings: ReadonlyArray<{ readonly command: KeyCommand; readonly keys: string; readonly title: string }> = [
  { command: 'focusNext', keys: 'Ctrl+Alt+]', title: 'Focus next group' },
  { command: 'focusPrevious', keys: 'Ctrl+Alt+[', title: 'Focus previous group' },
  { command: 'nextTab', keys: 'Ctrl+Alt+PageDown', title: 'Next tab' },
  { command: 'previousTab', keys: 'Ctrl+Alt+PageUp', title: 'Previous tab' },
  { command: 'splitRight', keys: 'Ctrl+Alt+\\', title: 'Split right' },
  { command: 'splitDown', keys: 'Ctrl+Alt+-', title: 'Split down' },
  { command: 'moveLeft', keys: 'Ctrl+Alt+Shift+ArrowLeft', title: 'Move tab to a new group on the left' },
  { command: 'moveRight', keys: 'Ctrl+Alt+Shift+ArrowRight', title: 'Move tab to a new group on the right' },
  { command: 'moveUp', keys: 'Ctrl+Alt+Shift+ArrowUp', title: 'Move tab to a new group above' },
  { command: 'moveDown', keys: 'Ctrl+Alt+Shift+ArrowDown', title: 'Move tab to a new group below' },
  { command: 'closeTab', keys: 'Ctrl+Alt+W', title: 'Close tab' },
  { command: 'maximize', keys: 'Ctrl+Alt+Enter', title: 'Maximize or restore group' },
  { command: 'float', keys: 'Ctrl+Alt+F', title: 'Float or dock group' },
  { command: 'toggleLeft', keys: 'Ctrl+Alt+B', title: 'Show or hide the left sidebar' },
  { command: 'toggleRight', keys: 'Ctrl+Alt+Shift+B', title: 'Show or hide the right sidebar' },
  { command: 'toggleBottom', keys: 'Ctrl+Alt+J', title: 'Show or hide the bottom panel' },
  { command: 'zen', keys: 'Ctrl+Alt+Z', title: 'Zen mode: the focused panel alone' },
]

const plain = {
  BracketRight: 'focusNext',
  BracketLeft: 'focusPrevious',
  PageDown: 'nextTab',
  PageUp: 'previousTab',
  Backslash: 'splitRight',
  Minus: 'splitDown',
  KeyW: 'closeTab',
  Enter: 'maximize',
  NumpadEnter: 'maximize',
  KeyF: 'float',
  KeyB: 'toggleLeft',
  KeyJ: 'toggleBottom',
  KeyZ: 'zen',
} satisfies Readonly<Record<string, KeyCommand>>

const shifted = {
  ArrowLeft: 'moveLeft',
  ArrowRight: 'moveRight',
  ArrowUp: 'moveUp',
  ArrowDown: 'moveDown',
  KeyB: 'toggleRight',
} satisfies Readonly<Record<string, KeyCommand>>

/** A key map read by physical key code: a code the map does not bind is simply not a command. */
const commandIn = (map: Readonly<Record<string, KeyCommand>>, code: string): KeyCommand | undefined => map[code]

/**
 * The command a key press runs, if any. It reads the physical key (`code`): with Alt held, macOS reports a typed
 * character in `key` (Option+] is "‘"), which would make the bindings layout- and platform-dependent.
 */
export const commandFor = (code: string, modifiers: Modifiers): KeyCommand | undefined => {
  if (!modifiers.ctrlKey || !modifiers.altKey || modifiers.metaKey) return undefined
  return commandIn(modifiers.shiftKey ? shifted : plain, code)
}

/** Ctrl+Alt+1…9: the saved layout at that place in name order (Arc's Ctrl+1, Ctrl+2 between spaces). */
const layoutIndexFor = (code: string, modifiers: Modifiers): number | undefined => {
  const digit = /^Digit([1-9])$/u.exec(code)?.[1]
  return digit === undefined || !modifiers.ctrlKey || !modifiers.altKey || modifiers.shiftKey || modifiers.metaKey ? undefined : Number(digit)
}

const appleGlyphs: ReadonlyArray<readonly [string, string]> = [
  ['Ctrl+', '⌃'],
  ['Alt+', '⌥'],
  ['Shift+', '⇧'],
  ['Enter', '↵'],
  ['ArrowLeft', '←'],
  ['ArrowRight', '→'],
  ['ArrowUp', '↑'],
  ['ArrowDown', '↓'],
]

/** A binding as a menu prints it beside its entry: Apple keyboards' glyphs (`⌃⌥\`), the typed names elsewhere. */
const keyLabel = (options: { readonly keys: string; readonly apple: boolean }) =>
  options.apple ? appleGlyphs.reduce((label, [name, glyph]) => label.replace(name, glyph), options.keys) : options.keys

/**
 * Names the key beside each entry of a layout menu a key runs (owner round 33, Linear's menus), from this table: the
 * entry's group action is its command, Dock is Float's. Written as `data-wb-keys`, which the menu's style prints.
 */
const entryKeys = (mark: readonly [name: string, value: string]): string | undefined => {
  const command =
    mark[0] === 'data-wb-action'
      ? mark[1] === 'dock'
        ? 'float'
        : mark[1]
      : mark[0] === 'data-wb-dock-toggle'
        ? mark[1] === 'left'
          ? 'toggleLeft'
          : 'toggleRight'
        : undefined
  const binding = keyBindings.find(each => each.command === command)
  return binding === undefined ? undefined : keyLabel({ keys: binding.keys, apple: /mac|iphone|ipad/iu.test(`${navigator.platform} ${navigator.userAgent}`) })
}

const labelMenu = (menu: Element) => {
  for (const item of menu.querySelectorAll('[data-wb-action], [data-wb-dock-toggle]')) {
    const name = item.hasAttribute('data-wb-action') ? 'data-wb-action' : 'data-wb-dock-toggle'
    const keys = entryKeys([name, item.getAttribute(name) ?? ''])
    if (keys !== undefined) item.setAttribute('data-wb-keys', keys)
  }
}

/** The keys a layout menu prints beside its entries, and the saved layout a Ctrl+Alt+digit switches to. */
export class KeyHints {
  static readonly label = keyLabel
  static readonly labelMenu = labelMenu
  /** The keys printed beside the entry its mark names (`['data-wb-action', 'zen']`), when a key runs it. */
  static readonly entry = entryKeys
  static readonly layoutIndex = layoutIndexFor
}

/** What the layout shows that Escape leaves. */
export interface KeyState {
  readonly menuOpen: boolean
  readonly zen: boolean
  readonly closing: boolean
}

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null)

/** Escape answers the close question first, then an open layout menu, then zen. */
const escaped = (state: KeyState): LayoutMessage | undefined => {
  if (state.closing) return { _tag: 'CancelledClose' }
  if (state.menuOpen) return { _tag: 'ToggledMenu', menu: null }
  return state.zen ? { _tag: 'Pressed', command: 'zen' } : undefined
}

/**
 * What a key press on the page asks of the layout: nothing while typing in a field (the composer keeps Enter, ⌘Enter and
 * Escape) and nothing on ⌘ (⌘K stays the shell's).
 */
const messageFor = (event: KeyboardEvent, state: KeyState): LayoutMessage | undefined => {
  if (event.defaultPrevented || editable(event.target)) return undefined
  if (event.key === 'Escape') return escaped(state)
  const command = commandFor(event.code, event)
  if (command !== undefined) return { _tag: 'Pressed', command }
  const index = layoutIndexFor(event.code, event)
  return index === undefined ? undefined : { _tag: 'ChosePreset', name: '', index }
}

/** The layout's answer to a key press, loaded with the key table. */
export class KeyPress {
  static readonly messageFor = messageFor
}
