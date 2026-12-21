import { Schema } from 'effect'
import { DropTarget, GroupId, Panel, PanelId, Rect } from '@notrecode/runtime-contracts/layout'

/** The pointer gesture's snapshot as the Model holds it; the machine that moves it lives in `gesture.ts`, with the body. */

/** Pixels a pressed tab must travel before it becomes a drag, so a click never moves a panel. */
export const dragThreshold = 4

/**
 * A panel dragged in from outside the layout (a thread list row): what a drop opens, as `OpenedPanel` would. It is not
 * open yet, so it has no id; an instance of it that is already open moves to the drop instead.
 */
export const PanelSource = Schema.Struct({ kind: Panel.fields.kind, params: Panel.fields.params, title: Panel.fields.title })
export type PanelSource = typeof PanelSource.Type

export const GestureState = Schema.Literals(['idle', 'pressed', 'dragging', 'resizing', 'movingFloat'])
export type GestureState = typeof GestureState.Type

export const GestureContext = Schema.Struct({
  panel: Schema.NullOr(PanelId),
  /** The outside panel a press started dragging (`panel` stays `null`). */
  source: Schema.NullOr(PanelSource),
  group: Schema.NullOr(GroupId),
  /** The resized branch's path and the boundary after child `index`. */
  path: Schema.Array(Schema.Int),
  index: Schema.Int,
  startX: Schema.Number,
  startY: Schema.Number,
  x: Schema.Number,
  y: Schema.Number,
  target: Schema.NullOr(DropTarget),
  /** The resized branch's sizes when the press started: a move sets sizes from these, so rounding never drifts. */
  startSizes: Schema.Array(Schema.Number),
  startRect: Schema.NullOr(Rect),
  /** The copy key (⌘ on Apple, Ctrl elsewhere) is held: a dragged tab's drop opens a second instance instead of moving it. */
  copy: Schema.Boolean,
})
export type GestureContext = typeof GestureContext.Type

export const Gesture = Schema.Struct({ value: GestureState, context: GestureContext })
export type Gesture = typeof Gesture.Type

export const idleContext: GestureContext = {
  panel: null,
  source: null,
  group: null,
  path: [],
  index: 0,
  startX: 0,
  startY: 0,
  x: 0,
  y: 0,
  target: null,
  startSizes: [],
  startRect: null,
  copy: false,
}

export const idleGesture: Gesture = { value: 'idle', context: idleContext }
