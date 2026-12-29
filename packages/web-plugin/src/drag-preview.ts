import { css } from '@notrecode/design/css'
import { Schema } from 'effect'

/**
 * Every reorder drag draws the same preview (owner 2026-12-19: "whenever dragging something we should have a proper
 * preview", the AI accounts page's): the row carried fades where it was, and an accent line shows where it lands, in
 * front of the row under the pointer on its upper half, behind it on its lower half.
 */

export const DropEdge = Schema.Literals(['before', 'after'])
export type DropEdge = typeof DropEdge.Type

/** One list's drag: the row carried (`''` none) and the row under the pointer with the edge it would land on. */
export const DragPreview = Schema.Struct({
  dragging: Schema.String,
  over: Schema.NullOr(Schema.Struct({ id: Schema.String, edge: DropEdge })),
})
export type DragPreview = typeof DragPreview.Type

const idle: DragPreview = { dragging: '', over: null }

const edgeAt = (input: { readonly y: number; readonly height: number }): DropEdge => (input.y < input.height / 2 ? 'before' : 'after')

const started = (id: string): DragPreview => ({ dragging: id, over: null })

/** The row carried over itself shows no line: dropped there it stays. */
const pointed = (state: DragPreview, input: { readonly id: string; readonly edge: DropEdge }): DragPreview =>
  input.id === state.dragging || (state.over?.id === input.id && state.over.edge === input.edge)
    ? state
    : { ...state, over: { id: input.id, edge: input.edge } }

const left = (state: DragPreview, id: string): DragPreview => (state.over?.id === id ? { ...state, over: null } : state)

/** The `data-dragging` attribute of a row: present on the row carried. */
const draggingAttr = (state: DragPreview, id: string) => (state.dragging === id ? '' : undefined)

/** The `data-drop-edge` attribute of a row: `before` or `after` on the row under the pointer. */
const dropEdgeAttr = (state: DragPreview, id: string) => (state.over?.id === id ? state.over.edge : undefined)

/** The order once `dragged` landed on `edge` of `target`; dropped on itself or an id the order lacks, it stays. */
const placed = (input: {
  readonly order: ReadonlyArray<string>
  readonly dragged: string
  readonly target: string
  readonly edge: DropEdge
}): ReadonlyArray<string> => {
  if (input.dragged === input.target || !input.order.includes(input.dragged) || !input.order.includes(input.target)) return input.order
  const rest = input.order.filter(id => id !== input.dragged)
  const at = rest.indexOf(input.target) + (input.edge === 'after' ? 1 : 0)
  return [...rest.slice(0, at), input.dragged, ...rest.slice(at)]
}

export const DragPreviews = { idle, edgeAt, started, pointed, left, draggingAttr, dropEdgeAttr, placed }

/**
 * A row a drag carries or lands on: faded while carried, an opaque ground so the browser's drag image reads, and the
 * 2 px accent line on the edge it would land on.
 */
export const dragPreviewRow = css.class({
  position: 'relative',
  '&[data-dragging]': { opacity: 0.4 },
  '&[data-drop-edge]::after': {
    content: '""',
    position: 'absolute',
    insetInline: 0,
    height: '2px',
    backgroundColor: 'accent',
    pointerEvents: 'none',
  },
  '&[data-drop-edge="before"]::after': { top: '-1px' },
  '&[data-drop-edge="after"]::after': { bottom: '-1px' },
})

/**
 * A tile in a grid that stands side by side with others: the same fading and accent line as `dragPreviewRow`, with
 * the line on the left for `before` and on the right for `after`. This class knows no width and no container: a list
 * whose columns fold into one turns the line back to top and bottom in its own styles, beside the rule that sets its
 * columns.
 */
export const dragPreviewTile = css.class({
  position: 'relative',
  '&[data-dragging]': { opacity: 0.4 },
  '&[data-drop-edge]::after': {
    content: '""',
    position: 'absolute',
    insetBlock: 0,
    width: '2px',
    backgroundColor: 'accent',
    pointerEvents: 'none',
  },
  '&[data-drop-edge="before"]::after': { insetInlineStart: '-1px' },
  '&[data-drop-edge="after"]::after': { insetInlineEnd: '-1px' },
})
