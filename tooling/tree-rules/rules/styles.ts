import { type TreeFile, treeRule } from '../rule.ts'

/**
 * The stylesheet rules read from the recipes, not from a build: `apps/web/test/styles.test.ts` proves them on the built
 * sheet, but it builds the whole UI against a wall-clock budget and sits in quarantine (plans/17 Q10), so a raw `:hover`
 * reached main on 2026-12-10 with no gate to stop it.
 */

/** What the stylesheet extractor scans (`scannedSources` in apps/web/src/vite-config.ts) and every plugin's own views. */
const scanned = /^(?:apps\/web|packages\/(?:design|web-plugin)|plugins\/docklayout)\/src\/|^plugins\/[^/]+\/src\/ui\//u

/** The text without its comments, which name the rules they keep (`&::after:is(:hover)`) without being one. */
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//gu, comment => comment.replace(/[^\n]/gu, '')).replace(/^[ \t]*\/\/.*$/gmu, '')

/** The span inside the braces that open at `open`, by balanced braces (a nested rule is part of it). */
const bodyAt = (text: string, open: number) => {
  let depth = 0
  let index = open
  for (; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1
    if (text[index] === '}') depth -= 1
    if (depth === 0) break
  }
  return { start: open + 1, end: index }
}

/** The body of every `name: { … }` condition in the text. */
const bodiesOf = (text: string, name: string): ReadonlyArray<{ readonly start: number; readonly end: number }> =>
  [...text.matchAll(new RegExp(`(?:^|[\\s{,])${name}\\s*:\\s*\\{`, 'gu'))].map(match => bodyAt(text, match.index + match[0].length - 1))

/** A quoted selector key: `'&:not(:hover) > x': {`. */
const selectorKeys = /(?:'([^'\n]*)'|"([^"\n]*)")\s*:\s*\{/gu

const hoverConditions = ['_hover', '_groupHover', '_peerHover']

/**
 * The hover rules a recipe breaks, one line each:
 * 1. a `:hover` selector outside `hoverable` (or a `@media (hover: hover)` key): a tap on a phone fires `:hover` and the
 *    rule sticks until the next tap (plans/17 WB6), so a hover rule is written `_hover` or under `hoverable`;
 * 2. a pseudo-element under a hover condition, or a hover condition under a pseudo-element: both compose to
 *    `::after:is(:hover, …)`, which can never match; a pseudo-element's own hover is `hoverable: { '&:hover::after': … }`.
 */
const hoverOffenders = ({ path, text: source }: TreeFile): ReadonlyArray<string> => {
  if (!source.includes('hover') && !source.includes('Hover')) return []
  const text = withoutComments(source)
  const line = (offset: number) => text.slice(0, offset).split('\n').length
  const media = [...bodiesOf(text, 'hoverable'), ...bodiesOf(text, `'@media \\(hover: hover\\)'`)]
  const found: Array<string> = []
  for (const match of text.matchAll(selectorKeys)) {
    const offset = match.index
    const selector = match[1] ?? match[2] ?? ''
    if (selector.includes(':hover') && !media.some(body => offset > body.start && offset < body.end))
      found.push(`${path}:${line(offset)}: '${selector}' is a :hover rule outside hoverable`)
    if (/::(?:before|after)/u.test(selector)) {
      const body = bodyAt(text, offset + match[0].length - 1)
      const inner = text.slice(body.start, body.end)
      if (hoverConditions.some(name => new RegExp(`(?:^|[\\s{,])${name}\\s*:`, 'u').test(inner)))
        found.push(`${path}:${line(offset)}: a hover condition inside '${selector}' can never match`)
    }
  }
  for (const name of hoverConditions)
    for (const body of bodiesOf(text, name))
      for (const match of text.slice(body.start, body.end).matchAll(selectorKeys))
        if (/::(?:before|after)/u.test(match[1] ?? match[2] ?? ''))
          found.push(`${path}:${line(body.start + match.index)}: '${match[1] ?? match[2]}' under ${name} can never match`)
  return found
}

/** One level of a selector's parentheses, or two: `:not([data-a]:has([data-b]) *)`. */
const inner = String.raw`(?:[^()]|\((?:[^()]|\([^()]*\))*\))*`
const pageWideHas = new RegExp(String.raw`:(?:is|not|where)\(${inner}:has\(${inner}\)[^(),]*[\s>+~][^(),]*[),]`, 'u')

/**
 * A `:has()` that `:is()`, `:not()` or `:where()` asks of an ancestor: `&:is(:root:has(#bar) *)`. A browser cannot tell
 * which nodes such a rule reaches, so every node put anywhere restyles the whole page. On 2026-12-29 four of them made a
 * terminal, which measures each new letter, block a thread for seconds.
 */
const pageWideHasOffenders = ({ path, text: source }: TreeFile): ReadonlyArray<string> => {
  if (!source.includes(':has(')) return []
  const text = withoutComments(source)
  return [...text.matchAll(/'([^'\n]*)'|"([^"\n]*)"/gu)].flatMap(match => {
    const selector = match[1] ?? match[2] ?? ''
    return pageWideHas.test(selector) ? [`${path}:${text.slice(0, match.index).split('\n').length}: '${selector}' restyles the whole page`] : []
  })
}

/**
 * The two pane rules a ported recipe keeps (the web design port, WW3). A pane is drawn inside a dock panel that can be
 * 360 px wide on a 1280 px screen, so its own layout cannot be keyed off the viewport: it sizes to its box (a container
 * query, `containerType` + `@container`) and the shell keeps the viewport. And motion spends a duration token
 * (`--notre-duration-fast`), never a number: only `transitionDuration`/`animationDuration` are token-typed, so the
 * `animation` and `transition` shorthands are the ways a literal slips in.
 */
interface PaneStyleDebt {
  /** A duration written as a number instead of a duration token. */
  readonly duration: number
  /** A viewport-driven layout inside a pane recipe: a `phone`/`wide` condition or a width `@media` rule. */
  readonly viewport: number
}

const viewportConditions: ReadonlyArray<string> = ['phone', 'wide']

/** What a viewport condition may still set in a pane: the 44 px touch seat, which follows the finger, not the window. */
const touchSeats = new Set(['minBlockSize', 'minHeight', 'minInlineSize', 'minWidth'])

const durationDeclarations = new Set(['animation', 'animationDelay', 'animationDuration', 'transition', 'transitionDelay', 'transitionDuration'])

/** A duration written by hand: `120ms`, `.4s`, and never `fast` or `base`. */
const literalDuration = /(?:^|[^\w-])\d+(?:\.\d+)?m?s\b/u

const declaration = /(?:^|[{,\s])([A-Za-z_$][\w$]*)\s*:\s*([^,{}\n]+)/gu

/** A width or height media rule in a pane's own recipe: the viewport standing in for the pane's box. */
const viewportMedia = /@media[^'"`\n]*\((?:max|min)-(?:width|height)\s*:/gu

const paneStyleDebt = (text: string): PaneStyleDebt => {
  let duration = 0
  for (const match of text.matchAll(declaration)) {
    if (!durationDeclarations.has(match[1] ?? '')) continue
    if (literalDuration.test(match[2] ?? '')) duration += 1
  }
  let viewport = 0
  for (const name of viewportConditions) {
    for (const body of bodiesOf(text, name)) {
      const keys = [...text.slice(body.start, body.end).matchAll(declaration)].map(match => match[1] ?? '')
      if (keys.length > 0 && keys.every(key => touchSeats.has(key))) continue
      viewport += 1
    }
  }
  return { duration, viewport: viewport + [...text.matchAll(viewportMedia)].length }
}

/**
 * The ported pane recipes, each at the debt measured when its row was written. Counts only ever go down: fix the recipe
 * and lower its row in the same change; a finding added on top fails. A recipe that does not exist yet starts clean.
 */
export const paneBaseline: ReadonlyMap<string, PaneStyleDebt> = new Map([
  // The remaining viewport conditions belong to the header and the composer; the title's phone shape, the message padding
  // and the rail follow the pane.
  ['plugins/threads/src/ui/thread-panel-part.ts', { duration: 0, viewport: 7 }],
  ['plugins/inbox/src/ui/notifications.ts', { duration: 0, viewport: 0 }],
  ['apps/web/src/web/views/status-marks.ts', { duration: 0, viewport: 0 }],
])

/** Hover rules a tap would leave stuck, or that can never match. */
export const hoverRules = treeRule({
  id: 'hover-rules',
  reads: path => scanned.test(path) && path.endsWith('.ts') && !path.endsWith('.d.ts'),
  scan: file => {
    const found = hoverOffenders(file)
    return found.length === 0 ? undefined : found
  },
})

/** Rules that make a browser restyle the whole page for each node put anywhere. */
export const pageWideHasRules = treeRule({
  id: 'page-wide-has',
  reads: path => scanned.test(path) && path.endsWith('.ts') && !path.endsWith('.d.ts'),
  scan: file => {
    const found = pageWideHasOffenders(file)
    return found.length === 0 ? undefined : found
  },
})

/** The literal durations and viewport layouts of the ported pane recipes. */
export const paneRecipes = treeRule({ id: 'pane-recipes', reads: path => paneBaseline.has(path), scan: file => paneStyleDebt(file.text) })

/** The readings, for the fixtures that prove what they match. */
export class StyleScan {
  static readonly hoverOffenders = hoverOffenders
  static readonly pageWideHasOffenders = pageWideHasOffenders
  static readonly paneStyleDebt = paneStyleDebt
}
