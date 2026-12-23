import { Mount } from '@effect/ui'
import { Effect, Stream } from 'effect'

/**
 * Where the open Status box sits: right on the thread's one line, which stays in sight under it (RM-5). The line is not
 * always at the same height: a running turn lists its subagents under it, a message arrives, the reader scrolls. So the
 * box follows the line while it is open, through one CSS variable on the box itself; folded, nothing is watched.
 */

/** How far over the composer's column the box ends; unset, the line is out of sight and the box clears the button back to the newest message. */
const overVariable = '--status-over'

/** How tall the open box may grow before it would cover the thread's header: an approval card on the composer pushes it up. */
const roomVariable = '--status-room'

/** The gap between the box and the line. */
const gap = 4

/** The box's distance over the column with the line out of sight: clear of the button back to the newest message. */
const overButton = 52

/** Two rows a finger can press: in a window too short for the box and what is under it, it still shows and scrolls. */
const leastRoom = 88

interface Edges {
  readonly top: number
  readonly bottom: number
}

/** The box's distance over the column, or `null` when the line is out of sight; at most half the conversation, so the rows keep room. */
export const statusOver = (options: { readonly line: Edges; readonly column: Edges; readonly conversation: Edges }): number | null => {
  const { line, column, conversation } = options
  // In sight: at least its upper half shows between the header and the composer.
  const seen = line.bottom > line.top && line.top >= conversation.top && (line.top + line.bottom) / 2 <= column.top
  return seen ? Math.round(Math.min(column.top - line.top + gap, (conversation.bottom - conversation.top) / 2)) : null
}

/** The room between the header and where the box ends, for a box `over` the column (`null`: the line is out of sight). */
export const statusRoom = (options: { readonly over: number | null; readonly column: Edges; readonly conversation: Edges }): number =>
  Math.max(leastRoom, Math.floor(options.column.top - (options.over ?? overButton) - options.conversation.top - gap))

export const FollowLine = Mount.makeStream('FollowLine', { args: {} }, (status: HTMLElement) =>
  Stream.callback<never>(() =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const column = status.parentElement
          const conversation = status.closest<HTMLElement>('[data-part="conversation"]')
          if (column === null || conversation === null) return () => undefined
          const place = () => {
            const line = conversation.querySelector(`[data-part="thread-line"][aria-controls="${CSS.escape(status.id)}"]`)
            const edges = { column: column.getBoundingClientRect(), conversation: conversation.getBoundingClientRect() }
            const over =
              line === null
                ? null
                : statusOver({
                    line: line.getBoundingClientRect(),
                    ...edges,
                  })
            status.style.setProperty(roomVariable, `${String(statusRoom({ over, ...edges }))}px`)
            if (over === null) status.style.removeProperty(overVariable)
            else status.style.setProperty(overVariable, `${String(over)}px`)
          }
          let frame = 0
          const later = () => {
            if (frame !== 0) return
            frame = requestAnimationFrame(() => {
              frame = 0
              place()
            })
          }
          const resized = new ResizeObserver(later)
          // The line moves between the Working row and its lane at rest, and rows come and go around it.
          const changed = new MutationObserver(later)
          const stop = () => {
            resized.disconnect()
            changed.disconnect()
            conversation.removeEventListener('scroll', later, true)
            cancelAnimationFrame(frame)
            frame = 0
          }
          const follow = () => {
            stop()
            if (!status.hasAttribute('data-open')) return
            resized.observe(column)
            resized.observe(conversation)
            changed.observe(conversation, { childList: true, subtree: true })
            // A scroll does not bubble: it is heard on its way down to the messages.
            conversation.addEventListener('scroll', later, { capture: true, passive: true })
            // Before the first frame of the open box, so it never opens in one place and jumps to another.
            place()
          }
          const toggled = new MutationObserver(follow)
          toggled.observe(status, { attributes: true, attributeFilter: ['data-open'] })
          follow()
          return () => {
            toggled.disconnect()
            stop()
          }
        }),
        release => Effect.sync(release),
      )
      return yield* Effect.never
    }),
  ),
)
