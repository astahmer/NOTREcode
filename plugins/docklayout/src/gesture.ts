import { Schema } from 'effect'
import { setup } from 'xstate/fsm'
import { dragThreshold, type Gesture, GestureContext, idleContext, PanelSource } from './gesture-schema.ts'
import { DropTarget, GroupId, PanelId, Rect } from '@notrecode/runtime-contracts/layout'

/**
 * The pointer gesture lifecycle as an XState v6 FSM (`xstate/fsm`, 1.3 kB): a pressed tab becomes a drag only past
 * a threshold (so does a panel pressed outside the layout, `pressSource`), a splitter press is a resize, a floating group's header press is a move. The machine owns which
 * transitions are legal (a release while idle does nothing, a second press while dragging is ignored); the
 * layout's `update` commits the layout change when a gesture ends in `release`. Its snapshot lives in the Model.
 */

const point = { x: Schema.Number, y: Schema.Number }

const gestureMachine = setup({
  schemas: {
    context: Schema.toStandardSchemaV1(GestureContext),
    events: {
      pressTab: Schema.toStandardSchemaV1(Schema.Struct({ panel: PanelId, ...point })),
      pressSource: Schema.toStandardSchemaV1(Schema.Struct({ source: PanelSource, ...point })),
      pressSplitter: Schema.toStandardSchemaV1(
        Schema.Struct({ path: Schema.Array(Schema.Int), index: Schema.Int, sizes: Schema.Array(Schema.Number), ...point }),
      ),
      pressFloat: Schema.toStandardSchemaV1(Schema.Struct({ group: GroupId, rect: Rect, ...point })),
      move: Schema.toStandardSchemaV1(Schema.Struct({ ...point, target: Schema.NullOr(DropTarget), copy: Schema.Boolean })),
      copy: Schema.toStandardSchemaV1(Schema.Struct({ copy: Schema.Boolean })),
      release: Schema.toStandardSchemaV1(Schema.Struct({})),
      cancel: Schema.toStandardSchemaV1(Schema.Struct({})),
    },
  },
}).createFSM({
  id: 'layout.gesture',
  context: idleContext,
  initial: 'idle',
  states: {
    idle: {
      on: {
        pressTab: ({ event }) => ({
          target: 'pressed',
          context: { ...idleContext, panel: event.panel, startX: event.x, startY: event.y, x: event.x, y: event.y },
        }),
        pressSource: ({ event }) => ({
          target: 'pressed',
          context: { ...idleContext, source: event.source, startX: event.x, startY: event.y, x: event.x, y: event.y },
        }),
        pressSplitter: ({ event }) => ({
          target: 'resizing',
          context: { ...idleContext, path: event.path, index: event.index, startSizes: event.sizes, startX: event.x, startY: event.y, x: event.x, y: event.y },
        }),
        pressFloat: ({ event }) => ({
          target: 'movingFloat',
          context: { ...idleContext, group: event.group, startRect: event.rect, startX: event.x, startY: event.y, x: event.x, y: event.y },
        }),
      },
    },
    pressed: {
      on: {
        // A press whose release was never seen (the pointer left the window) is replaced by the new one.
        pressTab: ({ event }) => ({ context: { ...idleContext, panel: event.panel, startX: event.x, startY: event.y, x: event.x, y: event.y } }),
        pressSource: ({ event }) => ({ context: { ...idleContext, source: event.source, startX: event.x, startY: event.y, x: event.x, y: event.y } }),
        move: ({ context, event }) =>
          Math.hypot(event.x - context.startX, event.y - context.startY) > dragThreshold
            ? { target: 'dragging', context: { x: event.x, y: event.y, target: event.target, copy: event.copy } }
            : { context: { x: event.x, y: event.y, copy: event.copy } },
        copy: ({ event }) => ({ context: { copy: event.copy } }),
        release: { target: 'idle', context: idleContext },
        cancel: { target: 'idle', context: idleContext },
      },
    },
    dragging: {
      on: {
        move: ({ event }) => ({ context: { x: event.x, y: event.y, target: event.target, copy: event.copy } }),
        copy: ({ event }) => ({ context: { copy: event.copy } }),
        release: { target: 'idle', context: idleContext },
        cancel: { target: 'idle', context: idleContext },
      },
    },
    resizing: {
      on: {
        move: ({ event }) => ({ context: { x: event.x, y: event.y } }),
        release: { target: 'idle', context: idleContext },
        cancel: { target: 'idle', context: idleContext },
      },
    },
    movingFloat: {
      on: {
        move: ({ event }) => ({ context: { x: event.x, y: event.y } }),
        release: { target: 'idle', context: idleContext },
        cancel: { target: 'idle', context: idleContext },
      },
    },
  },
})

export type GestureEvent = Parameters<typeof gestureMachine.transition>[1]

/** One transition, from and to the Model's plain snapshot. */
export const stepGesture = (gesture: Gesture, event: GestureEvent): Gesture => {
  const [next] = gestureMachine.transition({ status: 'active', value: gesture.value, context: gesture.context, output: undefined, error: undefined }, event)
  return next.value === gesture.value && next.context === gesture.context ? gesture : { value: next.value, context: next.context }
}
