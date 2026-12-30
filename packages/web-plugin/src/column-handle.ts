import { Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Queue, Schema, Stream } from 'effect'
import { css } from '@notrecode/design/css'

/**
 * The one width handle of the page (DSH's width handle, generalized): a separator drawn on a column's edge while the
 * pointer is near it. Drag it, nudge it with the arrow keys, or double-click it (or press Home) to go back to the
 * default. Everything that resizes a column draws this one component, so the drag, the keyboard, the `role="separator"`
 * and `aria-valuenow` are written once: the shell's centred page column (`ColumnHandle`'s `'centre'` anchor), the thread
 * panel's conversation column, and a plugin panel's own column such as the Files panel's tree (`'start'`).
 *
 * `anchor: 'centre'` is a centred column: its width is twice the pointer's distance from the centre, so the left arrow
 * widens it. `anchor: 'start'` is a column hanging from its container's start edge (a file tree beside its file): its
 * width is the pointer's distance from that edge, so the right arrow widens it. `anchor: 'end'` hangs from the box's end
 * edge (the thread's context column at the pane's right): its width is the distance to that edge, so the left arrow widens it.
 *
 * `anchor: 'bottom'` is a dock along the box's lower edge (DevTools under the page it inspects): `width`, `min` and `max`
 * are its height, the handle lies on its upper edge, and the up arrow makes it taller.
 */

/** The element whose edge and width the pointer drags against. */
const ColumnHandleProps = Schema.Struct({
  id: Schema.String,
  width: Schema.Number,
  min: Schema.Number,
  max: Schema.Number,
  /** The element the column sits in: `[data-thread-panel]`, the dock body (`[data-wb-body]`), a panel (`[data-files-panel]`). */
  scope: Schema.String,
  /** Inside `scope`, the box the column is measured against when it is not the scope itself (`null`: the scope). */
  track: Schema.NullOr(Schema.String),
  /** Where the width comes from: a centred column, or one hanging from the box's start, end or lower edge. */
  anchor: Schema.Literals(['centre', 'start', 'end', 'bottom']),
  label: Schema.String,
  tip: Schema.String,
})

const ColumnHandleMessage = UiSchema.TaggedEnum({ Resized: { width: Schema.NullOr(Schema.Number) } })

/** The width the reader asked for (the panel clamps it), or `null` for the default. */
const ColumnHandleEvents = UiSchema.TaggedEnum({ Resized: { width: Schema.NullOr(Schema.Number) } })

/**
 * The pointer is watched on the window once pressed, so a drag that leaves the strip keeps resizing until it is
 * released. A drag starts from the width drawn when it is pressed, so the edge keeps its distance to the pointer wherever
 * the strip was taken. `widest` is the caller's `max`, `width` the column's own, both followed as they change (a column
 * whose room grows with the window): a drag never reaches past `widest`, nor past the box it is measured in.
 */
const DragColumn = Mount.makeStream(
  'DragColumn',
  {
    args: {
      scope: Schema.String,
      track: Schema.NullOr(Schema.String),
      width: Schema.Number,
      widest: Schema.Number,
      anchor: Schema.Literals(['centre', 'start', 'end', 'bottom']),
    },
  },
  (handle: HTMLElement, args, changes) =>
    Stream.callback<number>(queue =>
      Effect.gen(function* () {
        let bounds = { width: args.width, widest: args.widest }
        yield* changes.pipe(
          Stream.runForEach(next => Effect.sync(() => (bounds = { width: next.width, widest: next.widest }))),
          Effect.forkScoped,
        )
        const onDown = (down: PointerEvent) => {
          const scope = handle.closest(args.scope)
          if (scope === null) return
          down.preventDefault()
          // A page inside a column of its own (Settings' section beside its list) is measured against that column, not the panel.
          const box = (args.track === null ? scope : (scope.querySelector(args.track) ?? scope)).getBoundingClientRect()
          const centre = box.left + box.width / 2
          const room = args.anchor === 'bottom' ? box.height : box.width
          const widest = room > 0 ? Math.min(room, bounds.widest) : bounds.widest
          const reach = (move: PointerEvent) => {
            if (args.anchor === 'bottom') return box.bottom - move.clientY
            if (args.anchor === 'centre') return 2 * Math.abs(move.clientX - centre)
            return args.anchor === 'start' ? move.clientX - box.left : box.right - move.clientX
          }
          const grabbed = reach(down) - Math.min(widest, bounds.width)
          const onMove = (move: PointerEvent) => Queue.offerUnsafe(queue, Math.round(Math.min(widest, reach(move) - grabbed)))
          const onUp = () => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
          }
          // A frame in the column would swallow the moves over it. Only a real pointer can be captured.
          if (down.isTrusted) handle.setPointerCapture(down.pointerId)
          window.addEventListener('pointermove', onMove)
          window.addEventListener('pointerup', onUp)
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            handle.addEventListener('pointerdown', onDown)
            // The drag is live: what a scene waits on instead of a timer.
            handle.setAttribute('data-drag', 'ready')
          }),
          () =>
            Effect.sync(() => {
              handle.removeEventListener('pointerdown', onDown)
              handle.removeAttribute('data-drag')
            }),
        )
        return yield* Effect.never
      }),
    ),
)

const styles = {
  // A strip wider than its line, so it is easy to hit; the line shows only while the pointer is on the strip. The strip
  // is the line's hover group: YumCSS cannot yet nest `&::after` under `_hover` (it writes an empty `:is()`).
  handle: css.class({
    position: 'absolute',
    inset: 0,
    cursor: 'col-resize',
    touchAction: 'none',
    borderRadius: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  line: css.class({
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: '11px',
    width: '2px',
    borderRadius: 'full',
    backgroundColor: 'transparent',
    pointerEvents: 'none',
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    _groupHover: { backgroundColor: 'border-strong' },
  }),
  across: css.class({ cursor: 'row-resize' }),
  lineAcross: css.class({ top: '3px', bottom: 'auto', left: 0, right: 0, width: 'auto', height: '2px' }),
}

const ColumnHandleDef = Html.component({
  name: 'ColumnHandle',
  props: ColumnHandleProps,
  model: Schema.Null,
  message: ColumnHandleMessage,
  events: ColumnHandleEvents,
})

export const ColumnHandle = ColumnHandleDef.make({
  init: $ => $.set(null),
  update: {
    Resized: ($, { width }) => $.emit(ColumnHandleEvents.Resized({ width })),
  },
  view: h =>
    h.div
      .attr('id', h.props.id)
      .class(`${styles.handle} group`, h.props.anchor === 'bottom' ? styles.across : '')
      .attr('data-part', 'column-handle')
      .attr('role', 'separator')
      .attr('aria-orientation', h.props.anchor === 'bottom' ? 'horizontal' : 'vertical')
      .attr('aria-label', h.props.label)
      .attr('aria-valuemin', String(h.props.min))
      .attr('aria-valuemax', String(h.props.max))
      .attr('aria-valuenow', String(h.props.width))
      .attr('tabindex', '0')
      .attr('data-tip', h.props.tip)
      .onMount(
        DragColumn({ scope: h.props.scope, track: h.props.track, width: h.props.width, widest: h.props.max, anchor: h.props.anchor }).pipe(
          Mount.map(width => ColumnHandleMessage.Resized({ width })),
        ),
      )
      .children(
        h.span
          .class(styles.line, h.props.anchor === 'bottom' ? styles.lineAcross : '')
          .attr('data-part', 'column-line')
          .attr('aria-hidden', 'true'),
      )
      .on('dblclick', ColumnHandleMessage.Resized({ width: null }))
      .on(
        'keydown',
        ({ key, shift }) => {
          // Arrows move the column's edge (left widens a centred column, right widens one hanging from the start), Shift
          // further; Home goes back to the default. A move never leaves the bounds the caller declared.
          const step = shift ? 64 : 32
          const grow = h.props.anchor === 'start' ? 1 : -1
          const moved = (delta: number) => Math.min(h.props.max, Math.max(h.props.min, h.props.width + delta))
          if (key === 'Home') return ColumnHandleMessage.Resized({ width: null })
          if (h.props.anchor === 'bottom') {
            if (key === 'ArrowUp') return ColumnHandleMessage.Resized({ width: moved(step) })
            return key === 'ArrowDown' ? ColumnHandleMessage.Resized({ width: moved(-step) }) : undefined
          }
          if (key === 'ArrowRight') return ColumnHandleMessage.Resized({ width: moved(grow * step) })
          if (key === 'ArrowLeft') return ColumnHandleMessage.Resized({ width: moved(-grow * step) })
          return undefined
        },
        { preventDefault: true },
      ),
})
