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

/**
 * The drag itself: a press on a grip starts one, each move that changes the landing reports `Over`, the release reports
 * `Drop` where it last was, a cancelled touch or an Escape reports `Cancel`.
 */
const watch = (list: HTMLElement, args: { readonly row: string; readonly grip: string }): Stream.Stream<RowDrag> =>
  Stream.callback<RowDrag>(queue =>
    Effect.gen(function* () {
      /** Takes the window's listeners off when a drag ends; `null` while no drag runs. */
      let release: (() => void) | null = null
      /**
       * Where a row would land: how many of the other rows have their middle above the pointer, which is the `index` the
       * move takes (the list without the moving row).
       */
      const landing = (id: string, y: number) =>
        Array.from(list.querySelectorAll(`[${args.row}]`)).filter(row => {
          if (row.getAttribute(args.row) === id) return false
          const box = row.getBoundingClientRect()
          return y > box.top + box.height / 2
        }).length
      const onDown = (down: PointerEvent) => {
        if (!down.isPrimary || down.button !== 0 || release !== null) return
        if (!(down.target instanceof Element)) return
        const grip = down.target.closest(`[${args.grip}]`)
        const row = grip?.closest(`[${args.row}]`)
        const id = row?.getAttribute(args.row) ?? ''
        if (!(grip instanceof HTMLElement) || id === '') return
        down.preventDefault()
        grip.setPointerCapture(down.pointerId)
        let index = landing(id, down.clientY)
        const offer = (drag: RowDrag) => Queue.offerUnsafe(queue, drag)
        offer({ _tag: 'Over', id, index })
        const onMove = (move: PointerEvent) => {
          if (move.pointerId !== down.pointerId) return
          const next = landing(id, move.clientY)
          if (next === index) return
          index = next
          offer({ _tag: 'Over', id, index })
        }
        const onUp = (up: PointerEvent) => {
          if (up.pointerId !== down.pointerId) return
          release?.()
          offer({ _tag: 'Drop', id, index })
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
          window.removeEventListener('pointermove', onMove, true)
          window.removeEventListener('pointerup', onUp, true)
          window.removeEventListener('pointercancel', onCancel, true)
          window.removeEventListener('keydown', onKey, true)
          release = null
        }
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
