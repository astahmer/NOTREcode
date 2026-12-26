import { Mount } from '@effect/ui'
import { Effect, Queue, Stream } from 'effect'

/**
 * A phone's thread header keeps its pinned chips (`SlotItem.pinned`) on its one 44 px line only while they fit beside the
 * title's floor; the rest move into the thread's ⋯ (`fold.pinnedShown`), as GitHub's and Linear's phone bars do
 * (priority+). Before this a chip that did not fit wrapped onto a second line the bar clipped, unseen and still in the tab
 * order. The measure reads the bar's own boxes, so the header's CSS stays the one place that lays it out.
 */

/** The shell's phone breakpoint (`@notrecode/design` preset `phone`, docklayout's `data-phone`). */
const phoneQuery = '(max-width: 767px)'

const readableTitle = 96

/** A chip seen in the bar: its drawn width, inner gaps included, and how many flex boxes it lays out (none adds no gap). */
interface ChipExtent {
  readonly width: number
  readonly boxes: number
}

/** A chip moved to the ⋯ before it was ever measured: as wide as one 44 px phone target. */
const unmeasured: ChipExtent = { width: 44, boxes: 1 }

/** How many chips, in order, fit in `room` with `gap` between laid-out boxes; a fraction of a pixel is not overflow. */
export const pinnedThatFit = (options: { readonly chips: ReadonlyArray<ChipExtent>; readonly room: number; readonly gap: number }): number => {
  let used = 0
  let laidOut = 0
  for (const [index, chip] of options.chips.entries()) {
    if (chip.boxes > 0) {
      used += chip.width + (laidOut > 0 ? options.gap : 0)
      laidOut += 1
    }
    if (used > options.room + 0.5) return index
  }
  return options.chips.length
}

/** The boxes an element lays out in its flex row: itself, or its children's when it is `display: contents`. */
const boxesOf = (element: Element): ReadonlyArray<Element> => {
  const display = getComputedStyle(element).display
  if (display === 'none') return []
  if (display === 'contents') return [...element.children].flatMap(boxesOf)
  return [element]
}

const extentOf = (element: Element, gap: number): ChipExtent => {
  const boxes = boxesOf(element)
  const width = boxes.reduce((sum, box) => sum + box.getBoundingClientRect().width, 0) + gap * Math.max(0, boxes.length - 1)
  return { width, boxes: boxes.length }
}

/**
 * How many pinned chips the phone header has room for, each time it changes; `null` on a wide page (its header wraps a
 * row instead). Room is the actions slot's own width plus what the title holds past its floor (`flex-basis`): the title
 * grows into free space, and the slot shrinks only once that is gone. A chip moved to the ⋯ keeps the width it last
 * had in the bar, so it comes back only when that fits again.
 */
export const FitHeader = Mount.makeStream('FitHeader', { args: {} }, (header: Element) =>
  Stream.callback<number | null>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const seen = new Map<string, ChipExtent>()
        const resized = new ResizeObserver(() => measure())
        // Each box is observed once: observing reports its size at once, so observing again on every measure would loop.
        const observed = new WeakSet<Element>()
        const observe = (element: Element) => {
          if (observed.has(element)) return
          observed.add(element)
          resized.observe(element)
        }
        const range = document.createRange()
        const wrapTitle = () => {
          const title = header.querySelector('[data-breadcrumb-title]')
          if (title === null) {
            header.removeAttribute('data-header-wrap')
            return
          }
          observe(title)
          const lead = header.querySelector('[data-part="header-lead"]')
          for (const element of [...header.children].flatMap(boxesOf)) if (element !== lead) observe(element)
          const style = header instanceof HTMLElement ? header.style : null
          const height = style?.height
          if (style !== null) style.height = `${String(header.getBoundingClientRect().height)}px`
          header.removeAttribute('data-header-wrap')
          const drawn = title.getBoundingClientRect().width
          range.selectNodeContents(title)
          // The ellipsis draws at the first missing fraction of a pixel, so 0.02 only absorbs layout rounding.
          if (drawn + 0.02 < Math.min(range.getBoundingClientRect().width, readableTitle)) header.setAttribute('data-header-wrap', '')
          if (style !== null) style.height = height ?? ''
        }
        const measure = () => {
          // The header resizes as the page crosses the phone breakpoint: watched on a wide page too.
          observe(header)
          if (!globalThis.matchMedia(phoneQuery).matches) {
            wrapTitle()
            return Queue.offerUnsafe(queue, null)
          }
          header.removeAttribute('data-header-wrap')
          const slot = header.querySelector('[data-wb-slot="thread.header.actions"]')
          const title = header.querySelector('h1')
          if (slot === null || title === null) return Queue.offerUnsafe(queue, null)
          const gap = Number.parseFloat(getComputedStyle(slot).columnGap) || 0
          observe(slot)
          const chips = [...slot.children].flatMap(child => {
            const drawn = child.getAttribute('data-wb-slot-item')
            if (drawn !== null) {
              const extent = extentOf(child, gap)
              for (const box of boxesOf(child)) observe(box)
              seen.set(drawn, extent)
              return [extent]
            }
            const spilled = child.getAttribute('data-wb-slot-spilled')
            return spilled === null ? [] : [seen.get(spilled) ?? unmeasured]
          })
          const floor = Number.parseFloat(getComputedStyle(title).flexBasis) || 0
          const room = slot.getBoundingClientRect().width + Math.max(0, title.getBoundingClientRect().width - floor)
          Queue.offerUnsafe(queue, pinnedThatFit({ chips, room, gap }))
        }
        // A chip that loads, or redraws as something else (`alone` to `2 watching`), changes the bar's boxes.
        const changed = new MutationObserver(() => measure())
        changed.observe(header, { childList: true, subtree: true, characterData: true })
        measure()
        return () => {
          resized.disconnect()
          changed.disconnect()
        }
      }),
      stop => Effect.sync(stop),
    ),
  ).pipe(Stream.changes),
)

/**
 * Whether the context column is on screen beside the conversation, each time that changes. The pane's width decides it in
 * CSS (`styles.context` in the thread panel: 56rem and more, and a card to show), so the measure reads the column's own
 * box instead of a second breakpoint: the header and the composer's dock then draw a fact the column shows only where it
 * does not (`contextPlace`).
 */
export const ContextShown = Mount.makeStream('ContextShown', { args: {} }, (host: Element) =>
  Stream.callback<boolean>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const measure = () => Queue.offerUnsafe(queue, host.getClientRects().length > 0)
        // A box that stops being drawn reports a zero size, and one drawn again its width: both come back here.
        const resized = new ResizeObserver(measure)
        resized.observe(host)
        measure()
        return () => resized.disconnect()
      }),
      stop => Effect.sync(stop),
    ),
  ).pipe(Stream.changes),
)

/**
 * Where the column stands in a thread panel, the `context` slot param of the header and the composer's dock (one home per
 * fact, owner round 44): `column` while its cards are on screen, `folded` to its toggle, `strip` when the pane draws no
 * column (a narrow pane, a phone, a thread with no card). `shown` is measured: the pane's width decides it in CSS.
 */
export const contextPlace = (input: { readonly shown: boolean; readonly open: boolean | null }): 'column' | 'folded' | 'strip' =>
  !input.shown ? 'strip' : input.open === false ? 'folded' : 'column'
