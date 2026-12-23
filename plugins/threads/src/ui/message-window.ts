import type { Message as ThreadMessage } from '@notrecode/threads/contracts'

/**
 * How many messages a tab holds before the ones far from the reader are let go. A reader who scrolled a whole day of
 * agent work held every page of it: 6,000 messages kept 58,000 DOM nodes, and each streamed chunk redrew all of them
 * (`verification/bench/tab-memory`).
 */
export const windowLimit = 240

/** Fewest messages kept, whatever the pane shows: one page. */
const windowFloor = 80

/** How far from the pane rows are kept, in panes: twice the read-ahead (`prefetchScreens`), so a page let go is not read right back. */
const keptScreens = 4

/** Where the loaded messages can be cut: the ids of the first message to keep and of the first one to let go below. */
export interface WindowEdges {
  /** Every message before this one is far above the pane; null when none is. */
  readonly from: string | null
  /** This message and every one after it is far below the pane; null when none is. */
  readonly until: string | null
}

const uncut: WindowEdges = { from: null, until: null }

/** A row that stays while its message is loaded. A day's divider does not: it moves up when an older page of its day lands. */
const isRow = (row: Element) => row.getAttribute('aria-hidden') !== 'true' && row.getAttribute('data-part') !== 'divider'

/** A box that holds rows of its own: an open turn's, or the work of a turn still going. */
const isRowBox = (row: Element) => ['fold-group', 'turn-work'].includes(row.getAttribute('data-part') ?? '')

const idOf = (row: Element | undefined) => row?.getAttribute('data-message-id') ?? null

export class MessageWindow {
  /**
   * Reads which drawn messages lie far from the pane. Both edges are messages themselves out of reach, never the last one
   * in reach: the tool rows between two messages name none, so a cut at the last visible message could take rows on screen.
   * A selection holds the whole window: letting go of a row it spans would change what Copy takes.
   * Focus holds nothing (`releaseFocus`): a button pressed in the newest message would keep every page of the way up.
   */
  static readonly edges = (scroller: Element): WindowEdges => {
    const selection = scroller.ownerDocument.getSelection()
    if (selection !== null && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(scroller)) return uncut
    const pane = scroller.getBoundingClientRect()
    if (pane.height === 0) return uncut
    const top = pane.top - keptScreens * pane.height
    const bottom = pane.bottom + keptScreens * pane.height
    const rows = [...scroller.querySelectorAll('[data-message-id]')].map(row => ({ row, box: row.getBoundingClientRect() })).filter(({ box }) => box.height > 0)
    // Never the first row drawn: a reader above every row (in the space kept for older pages) may get a page in the same
    // draw as this cut, and `LaterReserve` measures what goes against a row that stays.
    return { from: idOf(rows.findLast(({ box }) => box.top < top)?.row), until: idOf(rows.slice(1).find(({ box }) => box.top > bottom)?.row) }
  }

  /** The row at a height of the pane: rows are in order, so a handful of boxes find it. A turn's box holds rows of its own. */
  static readonly rowAt = (parent: Element, y: number): Element | undefined => {
    const rows = [...parent.children].filter(isRow)
    let [low, high] = [0, rows.length - 1]
    while (low < high) {
      const middle = (low + high) >> 1
      if ((rows[middle]?.getBoundingClientRect().bottom ?? 0) > y) high = middle
      else low = middle + 1
    }
    const row = rows[low]
    return row !== undefined && isRowBox(row) ? (MessageWindow.rowAt(row, y) ?? row) : row
  }

  /** The first row drawn: another one says that an older page landed. */
  static readonly firstRow = (parent: Element): Element | undefined => {
    const row = [...parent.children].find(isRow)
    return row !== undefined && isRowBox(row) ? (MessageWindow.firstRow(row) ?? row) : row
  }

  /**
   * Lets go of the focus when it rests far from the pane. Taking a focused control off the page makes the browser lay the
   * page out in the middle of the draw, rows gone and their space not kept yet, and the reader would be moved.
   */
  static readonly releaseFocus = (scroller: Element): void => {
    const focused = scroller.ownerDocument.activeElement
    if (!(focused instanceof HTMLElement) || focused === scroller || !scroller.contains(focused)) return
    const pane = scroller.getBoundingClientRect()
    const box = focused.getBoundingClientRect()
    if (box.bottom < pane.top - pane.height || box.top > pane.bottom + pane.height) focused.blur()
  }

  /** The messages the edges keep, at least a page of them; the same array when nothing goes. */
  static readonly cut = (messages: ReadonlyArray<ThreadMessage>, edges: WindowEdges): ReadonlyArray<ThreadMessage> => {
    const at = (id: string | null) => (id === null ? -1 : messages.findIndex(message => message.id === id))
    const until = at(edges.until)
    const end = until === -1 ? messages.length : Math.min(messages.length, Math.max(until, windowFloor))
    const start = Math.max(0, Math.min(at(edges.from), end - windowFloor))
    return start === 0 && end === messages.length ? messages : messages.slice(start, end)
  }
}
