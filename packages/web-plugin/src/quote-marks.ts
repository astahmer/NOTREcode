/**
 * Quoted passages in a thread's timeline, ported from DSH's chat annotations (`@dshfiles/chat`
 * `src/annotate-selection.ts`, MIT): what a selection covers, where a quoted passage lives again, and the marks a page
 * paints on it. The timeline draws every posted message under an element carrying `data-message-id`; a quote names that
 * message and its text, and is found again whitespace-blind (rendered Markdown and a selection's text differ in line
 * breaks).
 *
 * Marks are CSS Custom Highlights, never wrapping elements: the timeline's DOM stays the timeline's, so a redraw cannot
 * lose or duplicate one. Their look is the design preset's (`::highlight(notre-quote)` and its siblings).
 */

const messageSelector = '[data-message-id]'
const blockSelector = 'p, li, blockquote, h1, h2, h3, h4, h5, h6, td, th, pre'

/** The highlight names the preset styles. */
const quoteHighlights = { drafts: 'notre-quote', saving: 'notre-quote-saving', active: 'notre-quote-active', flash: 'notre-quote-flash' } as const

interface QuoteBox {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/** A selection inside one message of the timeline. */
interface SelectedPassage {
  readonly text: string
  readonly messageId: string
  /** Viewport bounds of the whole selection. */
  readonly rect: QuoteBox
  /** The selection's last line, where a touch selection's end handle sits. */
  readonly end: QuoteBox
}

const elementOf = (node: Node): Element | null => (node instanceof Element ? node : node.parentElement)
const messageOf = (node: Node): Element | null => elementOf(node)?.closest(messageSelector) ?? null
const squash = (text: string | null): string => (text ?? '').replace(/\s+/gu, '')
const boxOf = (rect: DOMRect): QuoteBox => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom })

/** What `selection` covers, when it lies inside one message of `root`; undefined for anything else. */
const selected = (input: { readonly root: Element; readonly selection: Selection | null }): SelectedPassage | undefined => {
  const selection = input.selection
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return undefined
  const range = selection.getRangeAt(0)
  const message = messageOf(range.startContainer)
  if (message === null || message !== messageOf(range.endContainer) || !input.root.contains(message)) return undefined
  const text = selection.toString().trim()
  if (text === '') return undefined
  const rect = range.getBoundingClientRect()
  const last = [...range.getClientRects()].at(-1) ?? rect
  return { text, messageId: message.getAttribute('data-message-id') ?? '', rect: boxOf(rect), end: boxOf(last) }
}

const textNodes = (block: Element): ReadonlyArray<Text> => {
  const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  const nodes: Array<Text> = []
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) if (node instanceof Text) nodes.push(node)
  return nodes
}

/** The range `text` covers inside `block`, ignoring whitespace; undefined when the block does not hold it. */
const rangeOf = (input: { readonly block: Element; readonly text: string }): Range | undefined => {
  const needle = squash(input.text)
  if (needle === '') return undefined
  // Where each text node's characters start among the block's, whitespace left out: the text is searched whole and only
  // the two nodes that hold its ends are read character by character, so a very long passage costs no more to place.
  const nodes: Array<{ readonly node: Text; readonly start: number }> = []
  let flat = ''
  for (const node of textNodes(input.block)) {
    nodes.push({ node, start: flat.length })
    flat += squash(node.data)
  }
  const at = flat.indexOf(needle)
  if (at < 0) return undefined
  /** The node and the place in it of the block's character number `position`. */
  const locate = (position: number) => {
    const found = nodes.findLast(entry => entry.start <= position)
    if (found === undefined) return undefined
    let left = position - found.start
    for (const word of found.node.data.matchAll(/\S+/gu)) {
      if (left < word[0].length) return { node: found.node, offset: word.index + left }
      left -= word[0].length
    }
    return undefined
  }
  const from = locate(at)
  const last = locate(at + needle.length - 1)
  if (from === undefined || last === undefined) return undefined
  const range = input.block.ownerDocument.createRange()
  range.setStart(from.node, from.offset)
  range.setEnd(last.node, last.offset + 1)
  return range
}

/** Where a quote was selected: its text, and the message it names. */
interface QuotePlace {
  readonly text: string
  readonly messageId: string
}

/**
 * Finds quotes in the messages `root` draws now. One finder serves one paint: it reads each message's text at most once,
 * whatever the number of quotes, and reads the others only for a quote its own message does not hold (owner 2026-12-24:
 * 42 drafts read every drawn message 42 times on each frame of a streamed answer).
 */
const finder = (root: Element) => {
  const texts = new Map<Element, string>()
  const textOf = (element: Element) => {
    const known = texts.get(element)
    if (known !== undefined) return known
    const text = squash(element.textContent)
    texts.set(element, text)
    return text
  }
  let messages: ReadonlyArray<Element> | undefined
  const drawn = () => (messages ??= [...root.querySelectorAll(messageSelector)])

  /**
   * The element a quote points at: the smallest block of its message that holds the text, or the message itself when the
   * text crosses blocks. The message is the one `messageId` names while it is drawn, else the first that holds the text.
   */
  const targetOf = (quote: QuotePlace): Element | undefined => {
    const needle = squash(quote.text)
    if (needle === '') return undefined
    const holds = (element: Element) => textOf(element).includes(needle)
    const named = quote.messageId === '' ? undefined : drawn().find(each => each.getAttribute('data-message-id') === quote.messageId && holds(each))
    const message = named ?? drawn().find(holds)
    if (message === undefined) return undefined
    return [...message.querySelectorAll(blockSelector)]
      .filter(holds)
      .reduce<Element>((best, block) => (textOf(block).length < textOf(best).length ? block : best), message)
  }

  /** The range a quote covers: its own text when the target holds it, else the whole target. */
  const locate = (quote: QuotePlace): Range | undefined => {
    const target = targetOf(quote)
    if (target === undefined) return undefined
    const found = rangeOf({ block: target, text: quote.text })
    if (found !== undefined) return found
    const range = target.ownerDocument.createRange()
    range.selectNodeContents(target)
    return range
  }

  return { locate }
}

/** The range one quote covers in `root`; a caller with several uses one `finder`. */
const locate = (input: QuotePlace & { readonly root: Element }): Range | undefined => finder(input.root).locate(input)

/** The page's highlight registry; absent where the browser has no CSS Custom Highlights (the marks are then skipped). */
const registry = (): HighlightRegistry | undefined => ('CSS' in globalThis && 'highlights' in globalThis.CSS ? globalThis.CSS.highlights : undefined)

/**
 * Sets `owner`'s ranges of one highlight name: each view that paints keeps its own set, and the name's ranges are the
 * union, so two thread tabs painting their drafts never clear each other's.
 */
const owned = new Map<string, Map<object, ReadonlyArray<Range>>>()
const paint = (input: { readonly name: string; readonly owner: object; readonly ranges: ReadonlyArray<Range> }) => {
  const highlights = registry()
  if (highlights === undefined) return
  const byOwner = owned.get(input.name) ?? new Map<object, ReadonlyArray<Range>>()
  owned.set(input.name, byOwner)
  if (input.ranges.length === 0) byOwner.delete(input.owner)
  else byOwner.set(input.owner, input.ranges)
  const all = [...byOwner.values()].flat()
  if (all.length === 0) highlights.delete(input.name)
  else highlights.set(input.name, new Highlight(...all))
}

/** How long a revealed passage keeps its wash. */
const flashMillis = 1_600

/**
 * Scrolls `root`'s nearest scroller to the passage a quote names, centred, and washes it for a moment. Answers whether
 * the passage is drawn: a quote of a message the timeline no longer holds shows nothing, and the caller says so.
 */
const reveal = (input: { readonly root: Element; readonly text: string; readonly messageId: string }): boolean => {
  const range = locate(input)
  if (range === undefined) return false
  const anchor = elementOf(range.startContainer)
  anchor?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  washRange(range)
  return true
}

const washRange = (range: Range) => {
  const owner = {}
  paint({ name: quoteHighlights.flash, owner, ranges: [range] })
  setTimeout(() => paint({ name: quoteHighlights.flash, owner, ranges: [] }), flashMillis)
}

/** Washes `element`'s text for a moment, as a revealed quote is (a tool call a group's line pointed at). */
const flash = (input: { readonly element: Element }) => {
  const range = input.element.ownerDocument.createRange()
  range.selectNodeContents(input.element)
  washRange(range)
}

/** Viewport rectangles of a range's lines: where a pointer on a marked passage lands. */
const lines = (range: Range): ReadonlyArray<QuoteBox> => [...range.getClientRects()].map(boxOf)

/** The rectangle a range starts on, read from its first character: every line of a very long passage costs too much to measure on each scroll. */
const firstLine = (range: Range): QuoteBox | undefined => {
  const { startContainer: node, startOffset: from } = range
  if (node.nodeType === Node.TEXT_NODE && from < (node.nodeValue?.length ?? 0)) {
    const start = node.ownerDocument?.createRange()
    start?.setStart(node, from)
    start?.setEnd(node, from + 1)
    const box = start?.getClientRects()[0]
    if (box !== undefined) return boxOf(box)
  }
  return lines(range)[0]
}

/** Whether a point lies on one of a range's lines. */
const hits = (range: Range, x: number, y: number): boolean => lines(range).some(box => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)

/** Reading, finding and marking quoted passages of a thread's timeline. */
export class QuoteMarks {
  static readonly names = quoteHighlights
  static readonly selected = selected
  static readonly finder = finder
  static readonly locate = locate
  static readonly paint = paint
  static readonly reveal = reveal
  static readonly flash = flash
  static readonly lines = lines
  static readonly firstLine = firstLine
  static readonly hits = hits
}
