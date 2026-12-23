import { modKey } from '../keys.ts'
import { isDrawn } from './drawn.ts'
import { pointerOver } from './select.ts'
import { topLayer } from './top-layer.ts'

/** A person's input, dispatched: the events a browser sends for a press, a key or typed text, and the default action of each. */

const focusable =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex], [contenteditable]:not([contenteditable="false"])'
const buttonTypes = /^(?:button|submit|reset|checkbox|radio|image|file|color|range)$/u

type Field = HTMLInputElement | HTMLTextAreaElement
const fieldOf = (element: Element | null): Field | undefined =>
  (element instanceof HTMLInputElement && !buttonTypes.test(element.type)) || element instanceof HTMLTextAreaElement ? element : undefined
const editorOf = (element: Element | null): HTMLElement | undefined => {
  const host = element?.closest('[contenteditable]')
  return host instanceof HTMLElement && host.getAttribute('contenteditable') !== 'false' ? host : undefined
}

interface Modifiers {
  readonly altKey?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly shiftKey?: boolean
}

const modifierKeys = new Map<string, keyof Modifiers>([
  ['Alt', 'altKey'],
  ['Control', 'ctrlKey'],
  ['Meta', 'metaKey'],
  ['Shift', 'shiftKey'],
])

const modifiersOf = (names: ReadonlyArray<string>): Modifiers =>
  Object.fromEntries(
    names.map(name => {
      const key = modifierKeys.get(name === 'ControlOrMeta' ? modKey : name)
      if (key === undefined) throw new Error(`${name} is not a modifier key`)
      return [key, true]
    }),
  )

const mouse = (type: string, init: MouseEventInit = {}) => new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, ...init })
const pointer = (type: string, init: PointerEventInit = {}) =>
  new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true, pointerType: 'mouse', ...init })

/** Moves the pointer onto `element`: the one it leaves hears it first. */
export const hover = (element: Element | null, pointerType = 'mouse'): void => {
  const from = pointerOver.get()
  if (from === element) return
  if (from !== null && from.isConnected) {
    from.dispatchEvent(pointer('pointerout', { relatedTarget: element, pointerType }))
    from.dispatchEvent(mouse('mouseout', { relatedTarget: element }))
    for (let at: Element | null = from; at !== null && !(element !== null && at.contains(element)); at = at.parentElement) {
      at.dispatchEvent(pointer('pointerleave', { bubbles: false, relatedTarget: element, pointerType }))
      at.dispatchEvent(mouse('mouseleave', { bubbles: false, relatedTarget: element }))
    }
  }
  pointerOver.set(element)
  if (element === null) return
  element.dispatchEvent(pointer('pointerover', { relatedTarget: from, pointerType }))
  element.dispatchEvent(mouse('mouseover', { relatedTarget: from }))
  const entered: Array<Element> = []
  for (let at: Element | null = element; at !== null && !(from !== null && at.contains(from)); at = at.parentElement) entered.unshift(at)
  for (const at of entered) {
    at.dispatchEvent(pointer('pointerenter', { bubbles: false, relatedTarget: from, pointerType }))
    at.dispatchEvent(mouse('mouseenter', { bubbles: false, relatedTarget: from }))
  }
  element.dispatchEvent(pointer('pointermove', { pointerType }))
  element.dispatchEvent(mouse('mousemove'))
}

export interface ClickOptions {
  readonly button?: 'left' | 'right' | 'middle'
  readonly modifiers?: ReadonlyArray<string>
  readonly touch?: boolean
  readonly clickCount?: number
}

/** One press and release on `element`, with the focus and dismissals that come with it. */
export const click = (element: Element, options: ClickOptions = {}): void => {
  const button = { left: 0, middle: 1, right: 2 }[options.button ?? 'left']
  const pointerType = options.touch === true ? 'touch' : 'mouse'
  const held = modifiersOf(options.modifiers ?? [])
  const init = { button, detail: options.clickCount ?? 1, ...held }
  hover(element, pointerType)
  element.dispatchEvent(pointer('pointerdown', { ...init, buttons: 1, pointerType }))
  topLayer.pressed(element)
  if (element.dispatchEvent(mouse('mousedown', { ...init, buttons: 1 }))) {
    const target = element.closest<HTMLElement>(focusable)
    if (target !== null) target.focus()
    else if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) document.activeElement.blur()
  }
  element.dispatchEvent(pointer('pointerup', { ...init, pointerType }))
  element.dispatchEvent(mouse('mouseup', init))
  if (button === 2) element.dispatchEvent(pointer('contextmenu', { ...init, pointerType }))
  else if (element.isConnected) element.dispatchEvent(pointer(button === 0 ? 'click' : 'auxclick', { ...init, pointerType }))
}

/** A finger put down on `element` and kept there; the answer lifts it. */
export const hold = (element: Element): (() => void) => {
  element.dispatchEvent(pointer('pointerdown', { buttons: 1, pointerType: 'touch' }))
  topLayer.pressed(element)
  return () => void element.dispatchEvent(pointer('pointerup', { pointerType: 'touch' }))
}

const edited = (element: HTMLElement, inputType: string, data: string | null) =>
  element.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType, data }))
const mayEdit = (element: HTMLElement, inputType: string, data: string | null) =>
  element.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType, data }))

/** The text cursor put at the end of an editor, as a click past its last word does. */
const caretToEnd = (editor: HTMLElement) => {
  const selection = document.getSelection()
  if (selection === null) return
  selection.selectAllChildren(editor)
  selection.collapseToEnd()
}

/** Replaces the whole text of a field, a select or an editor, as `fill` does: one input event, then a change. */
export const fill = (element: Element, value: string): void => {
  const editor = editorOf(element)
  const field = fieldOf(element)
  if (field === undefined && editor === undefined) throw new Error(`<${element.tagName.toLowerCase()}> takes no text: fill a field or an editor.`)
  const target = field ?? editor
  target?.focus()
  if (field !== undefined) {
    field.value = value
    edited(field, 'insertText', value)
    field.dispatchEvent(new Event('change', { bubbles: true }))
  } else if (editor !== undefined) {
    editor.textContent = value
    caretToEnd(editor)
    edited(editor, 'insertText', value)
  }
}

interface AllSelected {
  of: Element | null
}
const allSelected: AllSelected = { of: null }

const editText = (inputType: string, data: string | null, change: (text: string) => { readonly text: string; readonly caret: number }) => {
  const field = fieldOf(document.activeElement)
  const editor = editorOf(document.activeElement)
  const target = field ?? editor
  if (target === undefined || (field !== undefined && field.readOnly) || !mayEdit(target, inputType, data)) return
  if (field !== undefined) {
    const next = change(field.value)
    field.value = next.text
    if (/^(?:text|search|url|tel|password|textarea)$/u.test(field.type)) field.setSelectionRange(next.caret, next.caret)
  } else if (editor !== undefined) {
    editor.textContent = change(allSelected.of === editor ? '' : (editor.textContent ?? '')).text
    caretToEnd(editor)
  }
  allSelected.of = null
  edited(target, inputType, data)
}

/** The selected range of a field; an editor's caret is its end. */
const range = (text: string): readonly [number, number] => {
  const field = fieldOf(document.activeElement)
  return [field?.selectionStart ?? text.length, field?.selectionEnd ?? text.length]
}

export const insertText = (data: string): void =>
  editText('insertText', data, text => {
    const [start, end] = range(text)
    return { text: text.slice(0, start) + data + text.slice(end), caret: start + data.length }
  })

const remove = (forward: boolean) =>
  editText(forward ? 'deleteContentForward' : 'deleteContentBackward', null, text => {
    const [start, end] = range(text)
    if (start !== end) return { text: text.slice(0, start) + text.slice(end), caret: start }
    const from = forward ? start : Math.max(0, start - 1)
    return { text: text.slice(0, from) + text.slice(forward ? start + 1 : start), caret: from }
  })

/** Tab's order: `tabindex` above 0 first, then the page's; inside the open modal only. */
const moveFocus = (back: boolean): void => {
  const reached = [...document.querySelectorAll<HTMLElement>(focusable)].filter(
    element => element.tabIndex >= 0 && isDrawn(element) && topLayer.reaches(element),
  )
  const order = [
    ...reached.filter(element => element.tabIndex > 0).toSorted((one, other) => one.tabIndex - other.tabIndex),
    ...reached.filter(element => element.tabIndex === 0),
  ]
  const active = document.activeElement
  const at = order.findIndex(element => element === active)
  const after = order.findIndex(element => active !== null && (active.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
  const next = at !== -1 ? at + (back ? -1 : 1) : back ? (after === -1 ? order.length : after) - 1 : Math.max(after, 0)
  const target = order.at(next % Math.max(order.length, 1))
  target?.focus()
}

const codes = new Map<string, string>([
  [' ', 'Space'],
  ['/', 'Slash'],
  ['\\', 'Backslash'],
  ['.', 'Period'],
  [',', 'Comma'],
  ['[', 'BracketLeft'],
  [']', 'BracketRight'],
  ['-', 'Minus'],
  ['=', 'Equal'],
  ['`', 'Backquote'],
  [';', 'Semicolon'],
  ["'", 'Quote'],
  ['?', 'Slash'],
])

/** The key each code types without Shift: `Period` names the same key as `.`. */
const unshifted = new Map([...codes].filter(([key]) => key !== '?').map(([key, code]) => [code, key]))

interface KeyName {
  readonly key: string
  readonly code: string
}

const keyOf = (name: string, shift: boolean): KeyName => {
  const letter = /^Key([A-Z])$/u.exec(name)?.[1]
  if (letter !== undefined) return { key: shift ? letter : letter.toLowerCase(), code: name }
  const digit = /^Digit(\d)$/u.exec(name)?.[1]
  if (digit !== undefined) return { key: digit, code: name }
  const typed = unshifted.get(name)
  if (typed !== undefined) return { key: typed, code: name }
  if (/^[a-z]$/iu.test(name)) return { key: shift ? name.toUpperCase() : name, code: `Key${name.toUpperCase()}` }
  if (/^\d$/u.test(name)) return { key: name, code: `Digit${name}` }
  return { key: name, code: codes.get(name) ?? name }
}

/** What the browser does with a key nobody prevented. */
const defaultAction = (key: string, held: Modifiers): void => {
  const active = document.activeElement
  const field = fieldOf(active)
  const editor = editorOf(active)
  const command = held.ctrlKey === true || held.metaKey === true
  if (command) {
    if (key.toLowerCase() !== 'a') return
    if (field !== undefined) field.select()
    if (editor !== undefined) allSelected.of = editor
    return
  }
  if (key === 'Tab') return moveFocus(held.shiftKey === true)
  if (key === 'Escape') return void topLayer.escape()
  if (key === 'Backspace') return remove(false)
  if (key === 'Delete') return remove(true)
  if (key === 'Enter') {
    if (active instanceof HTMLTextAreaElement || editor !== undefined) return insertText('\n')
    if (field instanceof HTMLInputElement) {
      field.dispatchEvent(new Event('change', { bubbles: true }))
      return field.form?.requestSubmit()
    }
    if (active?.matches('button, a[href], summary, input') === true && !active.matches('input[type="checkbox"], input[type="radio"]'))
      active.dispatchEvent(pointer('click', { detail: 0, ...held }))
    return
  }
  if (key === ' ' && active?.matches('button, summary, input[type="checkbox"], input[type="radio"], input[type="button"], input[type="submit"]') === true) {
    active.dispatchEvent(pointer('click', { detail: 0, ...held }))
    return
  }
  if (field instanceof HTMLInputElement && (key === 'Home' || key === 'End'))
    return field.setSelectionRange(key === 'Home' ? 0 : field.value.length, key === 'Home' ? 0 : field.value.length)
  if (key.length === 1 && held.altKey !== true) insertText(key)
}

/** One key or chord (`Shift+Enter`, `ControlOrMeta+k`) at the focused element. */
export const press = (chord: string): void => {
  const names = chord === '+' ? ['+'] : chord.split('+')
  const name = names.at(-1) ?? ''
  const held = modifiersOf(names.slice(0, -1))
  const own = modifierKeys.get(name)
  const { key, code } = keyOf(name, held.shiftKey === true)
  const init = { key, code, bubbles: true, cancelable: true, composed: true, ...held, ...(own === undefined ? {} : { [own]: true }) }
  const target = () => document.activeElement ?? document.body
  if (target().dispatchEvent(new KeyboardEvent('keydown', init))) defaultAction(key, held)
  target().dispatchEvent(new KeyboardEvent('keyup', { ...init, ...(own === undefined ? {} : { [own]: false }) }))
}

export const type = async (text: string): Promise<void> => {
  for (const char of text) {
    press(char === '\n' ? 'Enter' : char)
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

/** Lets the page answer one input before the next, as the way to a browser and back does: its fibers run, then a frame. */
export const settled = async (): Promise<void> => {
  await new Promise(resolve => globalThis.requestAnimationFrame(resolve))
  await new Promise(resolve => setTimeout(resolve, 0))
}
