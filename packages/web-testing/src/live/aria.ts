import { flatText, isDrawn } from './drawn.ts'

const inputRoles = new Map<string, string>([
  ['checkbox', 'checkbox'],
  ['radio', 'radio'],
  ['range', 'slider'],
  ['number', 'spinbutton'],
  ['search', 'searchbox'],
  ['button', 'button'],
  ['submit', 'button'],
  ['reset', 'button'],
  ['image', 'button'],
  ['text', 'textbox'],
  ['email', 'textbox'],
  ['tel', 'textbox'],
  ['url', 'textbox'],
])
const tagRoles = new Map<string, string>([
  ['ARTICLE', 'article'],
  ['BUTTON', 'button'],
  ['DIALOG', 'dialog'],
  ['FIELDSET', 'group'],
  ['FIGURE', 'figure'],
  ['FORM', 'form'],
  ['H1', 'heading'],
  ['H2', 'heading'],
  ['H3', 'heading'],
  ['H4', 'heading'],
  ['H5', 'heading'],
  ['H6', 'heading'],
  ['HR', 'separator'],
  ['IMG', 'img'],
  ['LI', 'listitem'],
  ['MAIN', 'main'],
  ['NAV', 'navigation'],
  ['OL', 'list'],
  ['OPTION', 'option'],
  ['OUTPUT', 'status'],
  ['PROGRESS', 'progressbar'],
  ['TABLE', 'table'],
  ['TD', 'cell'],
  ['TEXTAREA', 'textbox'],
  ['TH', 'columnheader'],
  ['TR', 'row'],
  ['UL', 'list'],
])

/** The role a screen reader gives `element`: its own `role`, else the one its tag carries. */
export const roleOf = (element: Element): string | undefined => {
  const named = element.getAttribute('role')?.trim().split(/\s+/u)[0]
  if (named !== undefined && named !== '') return named
  if (element instanceof HTMLInputElement) return inputRoles.get(element.type)
  if (element.tagName === 'A') return element.hasAttribute('href') ? 'link' : undefined
  if (element.tagName === 'SELECT') return element.hasAttribute('multiple') ? 'listbox' : 'combobox'
  return tagRoles.get(element.tagName)
}

/** Text with every part a screen reader skips left out; a named part inside (an icon's label) reads as its name. */
const spoken = (element: Element): string =>
  [...element.childNodes]
    .map(node => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
      if (!(node instanceof Element) || node.getAttribute('aria-hidden') === 'true' || !isDrawn(node)) return ''
      const label = node.getAttribute('aria-label') ?? node.getAttribute('alt')
      if (label !== null && label.trim() !== '') return ` ${label} `
      const inside = spoken(node)
      return /^(?:SPAN|B|I|EM|STRONG|CODE|KBD|MARK|SMALL|A)$/u.test(node.tagName) ? inside : ` ${inside} `
    })
    .join('')

export const labelsOf = (element: Element): ReadonlyArray<Element> => {
  const by = element.getAttribute('aria-labelledby')
  if (by !== null) return by.split(/\s+/u).flatMap(id => document.getElementById(id) ?? [])
  const around = element.closest('label')
  const named = element.id === '' ? [] : [...document.querySelectorAll('label')].filter(label => label.getAttribute('for') === element.id)
  return around === null || named.includes(around) ? named : [around, ...named]
}

const namedByContent = new Set([
  'button',
  'cell',
  'checkbox',
  'columnheader',
  'gridcell',
  'heading',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'row',
  'switch',
  'tab',
  'tooltip',
  'treeitem',
])

/** The accessible name: `aria-labelledby`, `aria-label`, a field's label, the content of a control, then `title`. */
export const accessibleName = (element: Element): string => {
  const by = element.getAttribute('aria-labelledby') === null ? '' : flatText(labelsOf(element).map(spoken).join(' '))
  if (by !== '') return by
  const label = element.getAttribute('aria-label')
  if (label !== null && label.trim() !== '') return flatText(label)
  if (element instanceof HTMLInputElement || element.tagName === 'SELECT' || element.tagName === 'TEXTAREA') {
    const labelled = flatText(labelsOf(element).map(spoken).join(' '))
    if (labelled !== '') return labelled
    if (element instanceof HTMLInputElement && /^(?:submit|button|reset)$/u.test(element.type)) return element.value
  }
  const alt = element.getAttribute('alt')
  if (alt !== null && alt !== '') return flatText(alt)
  const content = namedByContent.has(roleOf(element) ?? '') ? flatText(spoken(element)) : ''
  if (content !== '') return content
  return flatText(element.getAttribute('title') ?? element.getAttribute('placeholder') ?? '')
}
