import { Mount } from '@effect/ui'
import { css } from '@notrecode/design/css'
import { Effect, Queue, Schema, Stream } from 'effect'
import type { DropEdge } from './drag-preview.ts'

/**
 * A list's rows dragged into another order, shared by every list that has them (the message queue's handle first): pointer
 * events, so a mouse, a pen and a finger drag alike. `DragRows` mounts the drag on the list and reports a `RowDrag` as it
 * goes; `RowDrags` says where a landing falls (`edge`, the line `dragPreviewRow` draws), the order a drop makes
 * (`placed`) and where a row stands after it (`follows`), so two lists cannot disagree about any of them. A list names
 * the attributes that mark its own rows and their grips: a queue, a picker and a table each write their own, and nothing
 * here knows their words.
 */

/** A drag in progress, from a grip's pointer: the row it carries and where it would land. */
export const RowDrag = Schema.Union([
  Schema.TaggedStruct('Over', { id: Schema.String, index: Schema.Int }),
  Schema.TaggedStruct('Drop', { id: Schema.String, index: Schema.Int }),
  Schema.TaggedStruct('Cancel', {}),
])
export type RowDrag = typeof RowDrag.Type

/** How close to a scroll box's top or bottom edge a drag scrolls it, and the most a frame moves there. */
const scrollEdge = 40
const scrollPerFrame = 12
/** A tap on the grip neither drops the row nor starts edge scrolling. */
const dragThreshold = 4

/** How far one frame scrolls a box for a pointer `distance` px from its edge: faster nearer it, at least 1 px. */
const scrollStep = (distance: number) => Math.max(1, Math.ceil(((scrollEdge - Math.min(scrollEdge, Math.max(0, distance))) / scrollEdge) * scrollPerFrame))

interface EdgeScroll {
  readonly scroller: Element
  readonly direction: -1 | 1
  readonly distance: number
}

/**
 * The drag itself: a press on a grip starts one, each move that changes the landing reports `Over`, the release reports
 * `Drop` where it last was, a cancelled touch or an Escape reports `Cancel`. While the pointer rests near a scroll box's
 * top or bottom edge, each animation frame scrolls it there and counts the landing again.
 */
const watch = (list: HTMLElement, args: { readonly row: string; readonly grip: string }): Stream.Stream<RowDrag> =>
  Stream.callback<RowDrag>(queue =>
    Effect.gen(function* () {
      /** Takes the window's listeners off when a drag ends; `null` while no drag runs. */
      let release: (() => void) | null = null
      /**
       * Where a row would land: how many of the other rows come before the pointer in reading order, which is the `index`
       * the move takes (the list without the moving row). A row below the pointer's line counts; in the line it is on, a
       * row beside another row (their vertical ranges overlap and their horizontal ranges do not, the carried row
       * included) counts past its x middle, and a row alone in its line counts past its y middle.
       */
      const landing = (id: string, x: number, y: number) => {
        const rows = Array.from(list.querySelectorAll<HTMLElement>(`[${args.row}]`)).map(row => ({
          row,
          box: row.getBoundingClientRect(),
        }))
        return rows.filter(({ row, box }, index) => {
          if (row.getAttribute(args.row) === id) return false
          if (y >= box.bottom) return true
          if (y < box.top) return false
          const beside = rows.some(
            (other, at) =>
              at !== index && other.box.top < box.bottom && box.top < other.box.bottom && (other.box.right <= box.left || other.box.left >= box.right),
          )
          return beside ? x > box.left + box.width / 2 : y > box.top + box.height / 2
        }).length
      }
      /** The nearest vertical scroller around the list, the list itself included, else the page's own scroller. */
      const scrollerOf = (): Element | null => {
        const page = document.scrollingElement ?? document.documentElement
        const scrolls = (element: Element) => {
          if (element.scrollHeight <= element.clientHeight) return false
          const overflow = getComputedStyle(element).overflowY
          return element === page ? overflow !== 'hidden' && overflow !== 'clip' : /auto|scroll|overlay/u.test(overflow)
        }
        for (let element: Element | null = list; element !== null; element = element.parentElement) {
          if (scrolls(element)) return element
        }
        return page !== list && scrolls(page) ? page : null
      }
      /** The direction and strength of a scroll at pointer `y`, or null away from both edges or at the end of a scroll. */
      const edgeAt = (y: number): EdgeScroll | null => {
        const scroller = scrollerOf()
        if (scroller === null) return null
        const page = document.scrollingElement ?? document.documentElement
        const box = scroller.getBoundingClientRect()
        const top = scroller === page ? 0 : Math.max(0, box.top)
        const bottom = scroller === page ? scroller.clientHeight : Math.min(window.innerHeight, box.bottom)
        const topDistance = Math.abs(y - top)
        const bottomDistance = Math.abs(y - bottom)
        const nearTop = topDistance <= scrollEdge
        const nearBottom = bottomDistance <= scrollEdge
        if (!nearTop && !nearBottom) return null
        const direction: -1 | 1 = nearTop && (!nearBottom || topDistance <= bottomDistance) ? -1 : 1
        const distance = direction < 0 ? topDistance : bottomDistance
        const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        if (direction < 0 ? scroller.scrollTop <= 0 : scroller.scrollTop >= max) return null
        return { scroller, direction, distance }
      }
      const onDown = (down: PointerEvent) => {
        if (!down.isPrimary || down.button !== 0 || release !== null) return
        if (!(down.target instanceof Element)) return
        const grip = down.target.closest(`[${args.grip}]`)
        const row = grip?.closest(`[${args.row}]`)
        const id = row?.getAttribute(args.row) ?? ''
        if (!(grip instanceof HTMLElement) || id === '') return
        down.preventDefault()
        grip.setPointerCapture(down.pointerId)
        const pressedX = down.clientX
        const pressedY = down.clientY
        let x = pressedX
        let y = pressedY
        let moved = false
        let frame = 0
        let index = landing(id, x, y)
        const offer = (drag: RowDrag) => Queue.offerUnsafe(queue, drag)
        const cancelFrame = () => {
          if (frame === 0) return
          cancelAnimationFrame(frame)
          frame = 0
        }
        const tick = () => {
          frame = 0
          if (!list.isConnected) {
            release?.()
            return
          }
          const edge = edgeAt(y)
          if (edge === null) return
          const before = edge.scroller.scrollTop
          const max = Math.max(0, edge.scroller.scrollHeight - edge.scroller.clientHeight)
          const target = edge.direction < 0 ? Math.max(0, before - scrollStep(edge.distance)) : Math.min(max, before + scrollStep(edge.distance))
          if (target === before) return
          edge.scroller.scrollTop = target
          const next = landing(id, x, y)
          if (next !== index) {
            index = next
            offer({ _tag: 'Over', id, index })
          }
          const atEnd = edge.direction < 0 ? target <= 0 : target >= max
          if (!atEnd) frame = requestAnimationFrame(tick)
        }
        const syncScroll = () => {
          if (edgeAt(y) === null) {
            cancelFrame()
            return
          }
          if (frame === 0) frame = requestAnimationFrame(tick)
        }
        const onMove = (move: PointerEvent) => {
          if (move.pointerId !== down.pointerId) return
          x = move.clientX
          y = move.clientY
          if (!moved && Math.abs(x - pressedX) < dragThreshold && Math.abs(y - pressedY) < dragThreshold) return
          moved = true
          const next = landing(id, x, y)
          if (next !== index) {
            index = next
            offer({ _tag: 'Over', id, index })
          }
          syncScroll()
        }
        const onUp = (up: PointerEvent) => {
          if (up.pointerId !== down.pointerId) return
          release?.()
          offer(moved ? { _tag: 'Drop', id, index } : { _tag: 'Cancel' })
        }
        const onCancel = (cancel: PointerEvent) => {
          if (cancel.pointerId !== down.pointerId) return
          release?.()
          offer({ _tag: 'Cancel' })
        }
        const onKey = (key: KeyboardEvent) => {
          if (key.key !== 'Escape') return
          key.preventDefault()
          // The panel or the dialog around the list closes on Escape too, and this drag's press is the one a person undoes.
          key.stopImmediatePropagation()
          release?.()
          offer({ _tag: 'Cancel' })
        }
        // The list redraws the row under the pointer mid-drag, and a drop can end past the list: the window hears the drag.
        window.addEventListener('pointermove', onMove, true)
        window.addEventListener('pointerup', onUp, true)
        window.addEventListener('pointercancel', onCancel, true)
        window.addEventListener('keydown', onKey, true)
        release = () => {
          cancelFrame()
          window.removeEventListener('pointermove', onMove, true)
          window.removeEventListener('pointerup', onUp, true)
          window.removeEventListener('pointercancel', onCancel, true)
          window.removeEventListener('keydown', onKey, true)
          release = null
        }
        offer({ _tag: 'Over', id, index })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => list.addEventListener('pointerdown', onDown)),
        () =>
          Effect.sync(() => {
            list.removeEventListener('pointerdown', onDown)
            // A list that goes away mid-drag takes its drag with it: the window keeps no listener of a list that is gone.
            release?.()
          }),
      )
      return yield* Effect.never
    }),
  )

/**
 * The rows with the one at `from` taken out and put back at `index` of the list without it, as a drop leaves them: the
 * row is drawn where it landed before the move is read back. `from` outside the list returns the rows themselves.
 */
const placed = <T>(rows: ReadonlyArray<T>, from: number, index: number): ReadonlyArray<T> => {
  if (from < 0 || from >= rows.length) return rows
  const moving = rows.slice(from, from + 1)
  const rest = [...rows.slice(0, from), ...rows.slice(from + 1)]
  return [...rest.slice(0, index), ...moving, ...rest.slice(index)]
}

/**
 * Where the landing line goes on the row at `row` (its position in the whole list, the dragged row included), for a
 * dragged row at `from` and a landing `over` (its position in the list without the dragged row). No line on a row that
 * would land where it already is, nor on any row the landing does not name.
 */
const edge = (input: { readonly from: number; readonly over: number; readonly row: number }): DropEdge | undefined => {
  if (input.over === input.from) return undefined
  if (input.row !== input.over) return undefined
  return input.over < input.from ? 'before' : 'after'
}

/** Where the row at `index` stands once the row at `from` is taken out and put back at `to`. */
const follows = (index: number, from: number, to: number) => {
  if (index === from) return to
  const rest = index > from ? index - 1 : index
  return rest >= to ? rest + 1 : rest
}

export const RowDrags = { watch, placed, follows, edge }

/**
 * The drag of the list it mounts on: `row` and `grip` are the attributes that mark a row (its id is the value) and the
 * handle inside it that starts a drag.
 */
export const DragRows = Mount.makeStream('DragRows', { args: { row: Schema.String, grip: Schema.String } }, (list: HTMLElement, args) =>
  RowDrags.watch(list, args),
)

/**
 * What a row's drag starts from, the same in every list: grab under a mouse, closed while held, and 44 px under a finger.
 * The phone's mark stays 32 px wide over its row, and an inset box beside it takes the thumb that lands a few pixels off.
 */
export const rowGrip = css.class({
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  justifyContent: 'center',
  width: '20px',
  height: '28px',
  color: 'fg-subtle',
  cursor: 'grab',
  touchAction: 'none',
  position: 'relative',
  _active: { cursor: 'grabbing' },
  phone: {
    width: '32px',
    height: '44px',
    '&::before': { content: '""', position: 'absolute', insetBlock: 0, insetInline: '-6px' },
  },
  touch: { height: '44px' },
})
