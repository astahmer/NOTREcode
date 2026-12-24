import { Mount } from '@effect/ui'
import { QuoteMarks } from '@notrecode/web-plugin/quote-marks'
import { Duration, Effect, Queue, Schema, Stream } from 'effect'
import { ShownAnnotation } from './local-drafts.ts'

/**
 * The timeline's side of the annotations layer, ported from DSH's `AnnotateSelection.tsx` and `annotation-anchors.ts`
 * (`@dshfiles/chat`, MIT): it reads the person's selection, paints the drafts' highlights, measures where each draft's
 * margin pin goes and answers a reveal. The layer's Model keeps only what this reports, so the view stays a function of
 * data; nothing here decides what happens next.
 *
 * Delta from DSH: marks are CSS Custom Highlights on the quoted text itself (DSH marked the whole paragraph), one pin per
 * draft in the margin at the passage's first line instead of a stack of numbered markers with stacked popovers, and on a
 * phone the highlighted text itself is what a finger presses.
 */

export const Box = Schema.Struct({ left: Schema.Number, top: Schema.Number, right: Schema.Number, bottom: Schema.Number })
export type Box = typeof Box.Type

export const Pin = Schema.Struct({ id: Schema.String, index: Schema.Int, left: Schema.Number, top: Schema.Number, bottom: Schema.Number })
export type Pin = typeof Pin.Type

export const Passage = Schema.Struct({ text: Schema.String, messageId: Schema.String, rect: Box, end: Box, touch: Schema.Boolean })
export type Passage = typeof Passage.Type

export const Reveal = Schema.Struct({ at: Schema.Number, text: Schema.String, messageId: Schema.String })

export const SurfaceReport = Schema.Union([
  Schema.TaggedStruct('Selected', { passage: Passage }),
  Schema.TaggedStruct('Unselected', {}),
  /** Where each visible draft's pin sits (viewport px); `margin: false` when the pane leaves no margin for pins. */
  Schema.TaggedStruct('Placed', { pins: Schema.Array(Pin), margin: Schema.Boolean }),
  /** A press on a highlighted passage: the draft it marks, and the line pressed (viewport px). */
  Schema.TaggedStruct('PressedMark', { id: Schema.String, line: Box }),
  /** A press outside the layer's own UI, or Escape: an open popover closes. */
  Schema.TaggedStruct('Dismissed', {}),
])
export type SurfaceReport = typeof SurfaceReport.Type

/** What part of the layer's own UI a press landed in: the press keeps the selection the layer is acting on. */
export const layerUi = 'data-annotations-ui'

/** A touch selection is final once its handles stop moving: Android and iOS fire `selectionchange` while they drag. */
const touchSettle = Duration.millis(350)
/** Room the margin needs for a pin: below it, the pane is narrow and the highlighted text is the target. */
const marginNeeded = 36

const samePlacement = (left: SurfaceReport, right: SurfaceReport) => JSON.stringify(left) === JSON.stringify(right)

export const Surface = Mount.makeStream(
  'AnnotationsSurface',
  {
    args: {
      annotations: Schema.Array(ShownAnnotation),
      active: Schema.String,
      reveal: Schema.NullOr(Reveal),
      /** The passage the comment box is open on: it keeps its wash while the selection moves into the box. */
      pending: Schema.NullOr(Schema.Struct({ text: Schema.String, messageId: Schema.String })),
    },
  },
  (element: Element, initial, changes) =>
    Stream.callback<SurfaceReport>(queue =>
      Effect.gen(function* () {
        const panel = element.closest('[data-thread-panel]') ?? element.ownerDocument.body
        const scroller = panel.querySelector('[id^="thread-scroll"]') ?? panel
        const column = element.closest('[data-ui-region="thread.body"]')?.parentElement ?? scroller
        const owner = {}
        let current = initial
        let revealed = initial.reveal?.at ?? 0
        let ranges = new Map<string, Range>()
        let lastPlaced: SurfaceReport | undefined
        let pointerType = 'mouse'
        let dragging = false
        let pressedOwn = false
        // A touch selection's changes, read once they stop for `touchSettle`.
        const settling = yield* Queue.unbounded<null>()
        let frame = 0

        const report = (message: SurfaceReport) => Queue.offerUnsafe(queue, message)

        const select = () => {
          if (pressedOwn) return
          const passage = QuoteMarks.selected({ root: scroller, selection: window.getSelection() })
          report(passage === undefined ? { _tag: 'Unselected' } : { _tag: 'Selected', passage: { ...passage, touch: pointerType === 'touch' } })
        }

        const place = () => {
          const pane = scroller.getBoundingClientRect()
          const right = column.getBoundingClientRect().right
          const margin = pane.right - right >= marginNeeded
          const pins = margin
            ? current.annotations.flatMap(annotation => {
                const range = ranges.get(annotation.id)
                const first = range === undefined ? undefined : QuoteMarks.lines(range)[0]
                if (first === undefined || first.bottom <= pane.top || first.top >= pane.bottom) return []
                return [{ id: annotation.id, index: annotation.index, left: right + 8, top: first.top, bottom: first.bottom }]
              })
            : []
          const placed: SurfaceReport = { _tag: 'Placed', pins, margin }
          if (lastPlaced !== undefined && samePlacement(lastPlaced, placed)) return
          lastPlaced = placed
          report(placed)
        }

        const paint = () => {
          const marks = QuoteMarks.finder(scroller)
          ranges = new Map(
            current.annotations.flatMap(annotation => {
              const range = marks.locate({ text: annotation.text, messageId: annotation.messageId })
              if (range === undefined) return []
              const entry: [string, Range] = [annotation.id, range]
              return [entry]
            }),
          )
          // A draft that was not saved keeps its pin and loses its mark: an underline reads as saved.
          const states = new Map(current.annotations.map(annotation => [annotation.id, annotation.state]))
          const inState = (state: 'saving' | undefined) => [...ranges].flatMap(([id, range]) => (states.get(id) === state ? [range] : []))
          QuoteMarks.paint({ name: QuoteMarks.names.drafts, owner, ranges: inState(undefined) })
          QuoteMarks.paint({ name: QuoteMarks.names.saving, owner, ranges: inState('saving') })
          const active = states.get(current.active) === 'failed' ? undefined : ranges.get(current.active)
          const pending = current.pending === null ? undefined : marks.locate(current.pending)
          QuoteMarks.paint({ name: QuoteMarks.names.active, owner, ranges: [active, pending].filter(range => range !== undefined) })
          place()
        }

        // One paint per frame, whatever woke it: a streaming answer redraws the timeline many times a second.
        const schedule = () => {
          if (frame !== 0) return
          frame = requestAnimationFrame(() => {
            frame = 0
            paint()
          })
        }

        const onPointerDown = (event: PointerEvent) => {
          pressedOwn = event.target instanceof Element && event.target.closest(`[${layerUi}]`) !== null
          if (pressedOwn) return
          if (current.active !== '') report({ _tag: 'Dismissed' })
          pointerType = event.pointerType
          // A touch long-press selects with pointercancel and no pointerup: `selectionchange` carries the result.
          dragging = event.pointerType !== 'touch'
        }
        const onPointerUp = () => {
          dragging = false
          select()
        }
        const onClick = (event: MouseEvent) => {
          if (pressedOwn) {
            pressedOwn = false
            return
          }
          if (!(event.target instanceof Node) || !scroller.contains(event.target)) return
          if (window.getSelection()?.isCollapsed === false) return
          for (const [id, range] of ranges) {
            if (current.annotations.some(annotation => annotation.id === id && annotation.state === 'failed')) continue
            const line = QuoteMarks.lines(range).find(
              box => event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom,
            )
            if (line !== undefined) return report({ _tag: 'PressedMark', id, line })
          }
        }
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape' && current.active !== '') report({ _tag: 'Dismissed' })
        }
        const onSelectionChange = () => {
          if (dragging || pressedOwn) return
          if (pointerType !== 'touch') return select()
          Queue.offerUnsafe(settling, null)
        }

        const observer = new MutationObserver(schedule)
        observer.observe(scroller, { childList: true, subtree: true, characterData: true })
        window.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('pointerup', onPointerUp, true)
        document.addEventListener('pointercancel', onPointerUp, true)
        window.addEventListener('click', onClick, true)
        document.addEventListener('selectionchange', onSelectionChange)
        document.addEventListener('keydown', onKey)
        scroller.addEventListener('scroll', place, { passive: true })
        window.addEventListener('resize', schedule)
        paint()
        // A selection made while the layer's chunk was still loading is offered as soon as the layer is up.
        if (window.getSelection()?.isCollapsed === false) select()

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            observer.disconnect()
            window.removeEventListener('pointerdown', onPointerDown, true)
            document.removeEventListener('pointerup', onPointerUp, true)
            document.removeEventListener('pointercancel', onPointerUp, true)
            window.removeEventListener('click', onClick, true)
            document.removeEventListener('selectionchange', onSelectionChange)
            document.removeEventListener('keydown', onKey)
            scroller.removeEventListener('scroll', place)
            window.removeEventListener('resize', schedule)
            if (frame !== 0) cancelAnimationFrame(frame)
            QuoteMarks.paint({ name: QuoteMarks.names.drafts, owner, ranges: [] })
            QuoteMarks.paint({ name: QuoteMarks.names.saving, owner, ranges: [] })
            QuoteMarks.paint({ name: QuoteMarks.names.active, owner, ranges: [] })
          }),
        )

        yield* Stream.fromQueue(settling).pipe(
          Stream.debounce(touchSettle),
          Stream.runForEach(() => Effect.sync(select)),
          Effect.forkScoped,
        )

        yield* changes.pipe(
          Stream.runForEach(next =>
            Effect.sync(() => {
              current = next
              if (next.reveal !== null && next.reveal.at !== revealed) {
                revealed = next.reveal.at
                QuoteMarks.reveal({ root: scroller, text: next.reveal.text, messageId: next.reveal.messageId })
              }
              paint()
            }),
          ),
        )
        return yield* Effect.never
      }),
    ),
)
