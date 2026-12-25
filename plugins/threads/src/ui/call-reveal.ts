import { QuoteMarks } from '@notrecode/web-plugin/quote-marks'
import { Effect } from 'effect'

/** How long a reveal waits for the opened row to be drawn: the row opens through the timeline's facts, a frame or two. */
const revealWaitMs = 2_000

/** How long a message reveal waits: a thread opened for it reads its newest page first. */
const messageWaitMs = 6_000

/**
 * A group's line pressed (`page.timeline.tool.reveal`): the call `callId` opens through the thread view, then this
 * scrolls its row in the scroller `root` into view and washes its head with the highlight a quote's reveal uses. Loaded
 * with the first reveal, so a page that never opens a group carries none of it. Answers whether the row was drawn.
 */
/** The first element matching `selector` in the scroller `root`, once drawn, within `waitMs`. */
const drawnRow = (input: { readonly root: string; readonly selector: string; readonly waitMs: number }): Effect.Effect<Element | undefined> =>
  Effect.callback<Element>(resume => {
    const scroller = document.getElementById(input.root)
    if (scroller === null) return
    const found = scroller.querySelector(input.selector)
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const row = scroller.querySelector(input.selector)
      if (row === null) return
      observer.disconnect()
      resume(Effect.succeed(row))
    })
    observer.observe(scroller, { childList: true, subtree: true })
    return Effect.sync(() => observer.disconnect())
  }).pipe(
    Effect.timeout(input.waitMs),
    Effect.orElseSucceed(() => undefined),
  )

/**
 * Whether the reveal glides. A smooth scroll only survives a pane or two: the rows the jump skipped mount under the
 * glide and the browser drops it, so the reader landed nowhere near the turn (a jump to an old turn, 2026-12-22).
 * Further than that the row is put in place at once.
 */
const glides = (row: Element, root: string): boolean => {
  const pane = document.getElementById(root)?.getBoundingClientRect()
  if (pane === undefined || pane.height === 0) return false
  return Math.abs(row.getBoundingClientRect().top - pane.top) < pane.height * 2
}

/** How long the mark stays: long enough to still be there when a glide of a screen or two ends. */
const markMs = 2_400
const marker = 'data-landed'
let unmark: (() => void) | undefined

/**
 * The mark of the message a jump landed on (a search result, a link, the turn rail, the Messages list): the whole message
 * tinted and framed, with a bar at its side so it does not rest on colour alone. It is an attribute the design preset
 * draws, not an animation, so a picture holds it. One mark at a time: the next jump takes the last one's away.
 */
const mark = (element: Element): void => {
  unmark?.()
  element.setAttribute(marker, '')
  const timer = setTimeout(() => unmark?.(), markMs)
  unmark = () => {
    clearTimeout(timer)
    element.removeAttribute(marker)
    unmark = undefined
  }
}

const wash = (input: {
  readonly row: Element | undefined
  readonly part: string
  /** `words` washes the text (a call's head, a turn's footer), `message` marks the whole message, `none` only scrolls. */
  readonly as: 'words' | 'message' | 'none'
  readonly glide?: boolean
  readonly root: string
}): boolean => {
  if (input.row === undefined) return false
  input.row.scrollIntoView({ block: 'center', behavior: input.glide !== false && glides(input.row, input.root) ? 'smooth' : 'auto' })
  const element = input.row.querySelector(input.part) ?? input.row
  if (input.as === 'words') QuoteMarks.flash({ element })
  if (input.as === 'message') mark(element)
  return true
}

const reveal = (input: { readonly root: string; readonly callId: string }): Effect.Effect<boolean> =>
  drawnRow({ root: input.root, selector: `[data-call="${CSS.escape(input.callId)}"]:has([data-part="tool-body"])`, waitMs: revealWaitMs }).pipe(
    Effect.map(row => wash({ row, part: '[data-part="tool-head"]', as: 'words', root: input.root })),
  )

/**
 * The Media viewer's Jump to message (`page.timeline.message.reveal`): the message row scrolled into view and washed.
 * A thread just opened reads its messages first, so it waits longer than a group's reveal. Without `glide` the row is put
 * at its place in one step: a glide to a row that was not on the page moves text the reader has never seen, and
 * takes the reader's own next scroll with it.
 */
const revealMessage = (input: { readonly root: string; readonly messageId: string; readonly wash: boolean; readonly glide: boolean }): Effect.Effect<boolean> =>
  drawnRow({ root: input.root, selector: `[data-message-id="${CSS.escape(input.messageId)}"]`, waitMs: messageWaitMs }).pipe(
    Effect.map(row =>
      wash({ row, part: '[data-part="message-bubble"], [data-part="mail-body"]', as: input.wash ? 'message' : 'none', glide: input.glide, root: input.root }),
    ),
  )

/** `page.timeline.turn.reveal`: what plugins draw under the turn `runId`, its live slot while it runs, else its footer. */
const revealTurn = (input: { readonly root: string; readonly runId: string }): Effect.Effect<boolean> =>
  drawnRow({ root: input.root, selector: `[data-turn-run="${CSS.escape(input.runId)}"]`, waitMs: revealWaitMs }).pipe(
    Effect.map(row => wash({ row, part: ':scope > *', as: 'words', root: input.root })),
  )

export class CallReveal {
  static readonly reveal = reveal
  static readonly revealTurn = revealTurn
  static readonly revealMessage = revealMessage
}
