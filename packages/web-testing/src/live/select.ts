import { flatText, isDrawn } from './drawn.ts'
import { accessibleName, roleOf } from './aria.ts'
import { NeedsBrowser } from './needs-browser.ts'
import { topLayer } from './top-layer.ts'

/** A selector as Playwright reads one: CSS with its text and visibility pseudo-classes, `text=…`, `..`, and `>>` between parts. */

type Test = (element: Element) => boolean

export const textMatches = (text: string, wanted: string | RegExp, exact = false): boolean => {
  const flat = flatText(text)
  if (wanted instanceof RegExp) return new RegExp(wanted.source, wanted.flags.replace('g', '')).test(flat)
  return exact ? flat === flatText(wanted) : flat.toLowerCase().includes(flatText(wanted).toLowerCase())
}

const contentOf = (element: Element) =>
  element instanceof HTMLInputElement && /^(?:submit|button)$/u.test(element.type) ? element.value : (element.textContent ?? '')

/** The smallest elements whose text matches: an element whose child matches too is not one. */
export const byText = (root: ParentNode, wanted: string | RegExp, exact = false): ReadonlyArray<Element> => {
  const matching = [...root.querySelectorAll('*')].filter(
    element => !/^(?:SCRIPT|STYLE|HEAD|TITLE|META)$/u.test(element.tagName) && textMatches(contentOf(element), wanted, exact),
  )
  const set = new Set(matching)
  return matching.filter(element => ![...element.children].some(child => set.has(child)))
}

/** Splits at `separator` outside brackets and quotes. */
const splitOutside = (text: string, separator: RegExp): ReadonlyArray<{ readonly part: string; readonly by: string }> => {
  const parts: Array<{ part: string; by: string }> = []
  let depth = 0
  let quote = ''
  let part = ''
  let by = ''
  for (let at = 0; at < text.length; at++) {
    const char = text.charAt(at)
    if (char === '\\') {
      part += char + text.charAt(++at)
      continue
    }
    if (quote !== '') {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '(' || char === '[') depth++
    else if (char === ')' || char === ']') depth--
    const found = depth === 0 && quote === '' ? separator.exec(text.slice(at)) : null
    if (found !== null && found.index === 0 && found[0] !== '') {
      parts.push({ part, by })
      by = found[0]
      part = ''
      at += found[0].length - 1
      continue
    }
    part += char
  }

  return [...parts, { part, by }]
}

const unquoted = (argument: string) =>
  argument
    .trim()
    .replace(/^(["'])([\s\S]*)\1$/u, '$2')
    .replace(/\\(.)/gu, '$1')

interface Hovered {
  element: Element | null
}
const hovered: Hovered = { element: null }
/** The element the pointer rests on, for `:hover`. */
export const pointerOver = {
  get: () => hovered.element,
  set: (element: Element | null) => void (hovered.element = element),
}

const pseudo = new Map<string, (argument: string) => Test>([
  ['visible', () => isDrawn],
  ['has-text', argument => element => textMatches(contentOf(element), unquoted(argument))],
  [
    'text-is',
    argument => element =>
      textMatches(contentOf(element), unquoted(argument), true) &&
      ![...element.children].some(child => textMatches(contentOf(child), unquoted(argument), true)),
  ],
  [
    'text',
    argument => element =>
      textMatches(contentOf(element), unquoted(argument)) && ![...element.children].some(child => textMatches(contentOf(child), unquoted(argument))),
  ],
  ['popover-open', () => topLayer.isOpen],
  ['modal', () => topLayer.isModal],
  ['open', () => element => element.hasAttribute('open') || topLayer.isOpen(element)],
  ['hover', () => element => hovered.element !== null && element.contains(hovered.element)],
  ['focus-within', () => element => document.activeElement !== null && document.activeElement !== document.body && element.contains(document.activeElement)],
  ['enabled', () => element => 'disabled' in element && !element.hasAttribute('disabled')],
])
const pseudoAt = /^:(visible|has-text|text-is|text|popover-open|modal|open|hover|focus-within|enabled)(?![\w-])/u

/** One compound (`button.primary:visible`): the part CSS answers and the tests this file answers. */
interface Compound {
  readonly css: string
  readonly tests: ReadonlyArray<Test>
}

const compound = (text: string): Compound => {
  let css = ''
  const tests: Array<Test> = []
  let rest = text
  let depth = 0
  while (rest !== '') {
    const found = depth === 0 ? pseudoAt.exec(rest) : null
    const name = found?.[1]
    if (found === null || name === undefined) {
      const char = rest.charAt(0)
      if (char === '(' || char === '[') depth++
      if (char === ')' || char === ']') depth--
      if (depth > 0 && /^:(?:visible|has-text|text-is)\b/u.test(rest))
        throw new Error(`${text}: ${rest.slice(0, 12)}… inside another pseudo-class is not read here; filter the locator instead.`)
      css += char
      rest = rest.slice(1)
      continue
    }
    rest = rest.slice(found[0].length)
    let argument = ''
    if (rest.startsWith('(')) {
      const close = closing(rest)
      if (close === -1) throw new Error(`${text}: a parenthesis is not closed.`)
      argument = rest.slice(1, close)
      rest = rest.slice(close + 1)
    }
    const make = pseudo.get(name)
    if (make !== undefined) tests.push(make(argument))
  }

  return { css: css === '' ? '*' : css, tests }
}

/** The index of the parenthesis closing the one `text` starts with. */
const closing = (text: string): number => {
  let depth = 0
  let quote = ''
  for (let at = 0; at < text.length; at++) {
    const char = text.charAt(at)
    if (char === '\\') at++
    else if (quote !== '') quote = char === quote ? '' : quote
    else if (char === '"' || char === "'") quote = char
    else if (char === '(') depth++
    else if (char === ')' && --depth === 0) return at
  }
  return -1
}

const own = /:(?:visible|has-text|text-is|text|popover-open|modal|open|hover|focus-within|enabled)(?![\w-])/u

/** The elements to look at (`last`, plain CSS), and whether one of them matches the whole selector. */
interface ComplexTest {
  readonly last: string
  readonly test: (element: Element, scope: ParentNode) => boolean
}

const complexTest = (selector: string): ComplexTest => {
  const parts = splitOutside(selector.trim(), /^(?:\s*[>+~]\s*|\s+)/u).map(({ part, by }) => ({ ...compound(part), by: by.trim() }))
  const holds = (element: Element, at: number, scope: ParentNode): boolean => {
    const part = parts[at]
    if (part === undefined) return true
    const isScope = part.css === ':scope'
    if (isScope ? element !== scope : !element.matches(part.css)) return false
    if (!part.tests.every(test => test(element))) return false
    if (at === 0) return true
    if (part.by === '>') return element.parentElement !== null && holds(element.parentElement, at - 1, scope)
    if (part.by === '+') return element.previousElementSibling !== null && holds(element.previousElementSibling, at - 1, scope)
    if (part.by === '~') {
      for (let to = element.previousElementSibling; to !== null; to = to.previousElementSibling) if (holds(to, at - 1, scope)) return true
      return false
    }
    for (let up = element.parentElement; up !== null; up = up.parentElement) if (holds(up, at - 1, scope)) return true
    return false
  }

  return { last: parts.at(-1)?.css ?? '*', test: (element, scope) => holds(element, parts.length - 1, scope) }
}

/** `elements` once each, in the page's order. */
export const inOrder = (elements: Iterable<Element>): ReadonlyArray<Element> =>
  [...new Set(elements)].toSorted((one, other) => (one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))

const byCss = (root: ParentNode, selector: string): ReadonlyArray<Element> => {
  if (!own.test(selector)) return [...root.querySelectorAll(selector)]
  return inOrder(
    splitOutside(selector, /^,/u).flatMap(({ part }) => {
      if (!own.test(part)) return [...root.querySelectorAll(part.trim())]
      const { last, test } = complexTest(part)
      return [...root.querySelectorAll(last)].filter(element => test(element, root))
    }),
  )
}

/** Every element `selector` names under `root`, in the page's order. */
export const select = (root: ParentNode, selector: string): ReadonlyArray<Element> => {
  let roots: ReadonlyArray<ParentNode> = [root]
  for (const { part } of splitOutside(selector, /^\s*>>\s*/u)) {
    const step = part.trim()
    const find = (from: ParentNode): ReadonlyArray<Element> => {
      if (step === '..' || step === 'xpath=..') return from instanceof Element && from.parentElement !== null ? [from.parentElement] : []
      if (step.startsWith('xpath=') || step.startsWith('//')) throw new NeedsBrowser(`the XPath ${step}`)
      if (step.startsWith('text=')) {
        const wanted = step.slice('text='.length)
        const quoted = /^(["'])([\s\S]*)\1$/u.exec(wanted)
        return byText(from, quoted?.[2] ?? wanted, quoted !== null)
      }
      return byCss(from, step.startsWith('css=') ? step.slice('css='.length) : step)
    }
    const nth = /^nth=(-?\d+)$/u.exec(step)
    if (nth !== null) {
      const at = roots.at(Number(nth[1]))
      roots = at === undefined ? [] : [at]
      continue
    }
    roots = roots.length === 1 && roots[0] !== undefined ? find(roots[0]) : inOrder(roots.flatMap(from => [...find(from)]))
  }

  return roots.filter(found => found instanceof Element)
}

export interface RoleOptions {
  readonly name?: string | RegExp
  readonly exact?: boolean
  readonly checked?: boolean
  readonly disabled?: boolean
  readonly expanded?: boolean
  readonly pressed?: boolean
  readonly selected?: boolean
  readonly level?: number
  readonly includeHidden?: boolean
}

const aria = (element: Element, name: string) => element.getAttribute(`aria-${name}`) === 'true'

/** The elements a screen reader would call `role`, hidden ones left out unless asked. */
export const byRole = (root: ParentNode, role: string, options: RoleOptions = {}): ReadonlyArray<Element> =>
  [...root.querySelectorAll('*')].filter(element => {
    if (roleOf(element) !== role) return false
    if (options.includeHidden !== true && (!isDrawn(element) || element.closest('[aria-hidden="true"]') !== null)) return false
    if (options.name !== undefined && !textMatches(accessibleName(element), options.name, options.exact)) return false
    if (options.checked !== undefined && (element instanceof HTMLInputElement ? element.checked : aria(element, 'checked')) !== options.checked) return false
    if (options.disabled !== undefined && (element.hasAttribute('disabled') || aria(element, 'disabled')) !== options.disabled) return false
    if (options.expanded !== undefined && aria(element, 'expanded') !== options.expanded) return false
    if (options.pressed !== undefined && aria(element, 'pressed') !== options.pressed) return false
    if (options.selected !== undefined && aria(element, 'selected') !== options.selected) return false
    return options.level === undefined || Number(element.getAttribute('aria-level') ?? element.tagName.slice(1)) === options.level
  })
