import { topLayer } from './top-layer.ts'

const undrawnTags = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE', 'NOSCRIPT'])

interface StyledAway {
  selector: string | undefined
}

/** What the app's stylesheet hides, as a selector the app names (`LiveApp.undrawn`): no style rule is read here. */
export const styledAway: StyledAway = { selector: undefined }

/** Hidden by its own markup: `hidden`, an inline `display: none`, a closed dialog, popover or details. */
const hidesItself = (element: Element): boolean => {
  if (undrawnTags.has(element.tagName) || element.hasAttribute('hidden')) return true
  if (element instanceof HTMLElement && element.style.display === 'none') return true
  if (styledAway.selector !== undefined && element.matches(styledAway.selector)) return true
  const shut = element.tagName === 'DIALOG' ? !element.hasAttribute('open') : element.hasAttribute('popover')
  if (shut && !topLayer.isOpen(element)) return true
  const parent = element.parentElement
  return parent?.tagName === 'DETAILS' && !parent.hasAttribute('open') && element.tagName !== 'SUMMARY'
}

/**
 * Whether the page draws `element`, as far as its markup says: a rule of a stylesheet (a phone-only control, a
 * `display: none` class) is not read, except the few the app names (`styledAway`), so a claim about one stays in a browser.
 */
export const isDrawn = (element: Element): boolean => {
  if (!element.isConnected) return false
  if (element instanceof HTMLElement && element.style.visibility === 'hidden') return false
  for (let at: Element | null = element; at !== null; at = at.parentElement) if (hidesItself(at)) return false

  return true
}

const blockTags = new Set(
  'ADDRESS ARTICLE ASIDE BLOCKQUOTE DD DETAILS DIALOG DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TR UL'.split(
    ' ',
  ),
)

/** The drawn text of `element`: hidden parts left out, a new line around each block element. */
export const drawnText = (element: Element): string => {
  const read = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? ''
      return node.parentElement?.closest('pre, textarea') === null ? text.replace(/\s+/gu, ' ') : text
    }
    if (!(node instanceof Element)) return ''
    if (node !== element && hidesItself(node)) return ''
    if (node.tagName === 'BR') return '\n'
    const inside = [...node.childNodes].map(read).join('')
    return blockTags.has(node.tagName) && node !== element ? `\n${inside}\n` : inside
  }

  return read(element)
    .replace(/[ \t]*\n[ \t\n]*/gu, '\n')
    .trim()
}

/** Text as Playwright compares it: runs of white space are one space. */
export const flatText = (text: string): string =>
  text
    .replace(/[\u200b\u00ad]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
