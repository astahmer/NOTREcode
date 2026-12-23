import { Mount } from '@effect/ui'
import { Effect, Queue, Schema, Stream } from 'effect'

/**
 * The timeline's side of the "Since you left" row: it waits until the thread view read the reader's place (`data-seen="read"`)
 * and drew its messages (the thread view itself opens the pane on the "Since you left" line), and reports where the
 * reader is. The row's Model keeps only these reports; a jump to the line it asks for comes back as an arg (`jump`).
 */

export const Jump = Schema.Struct({ at: Schema.Number })

export const LandingReport = Schema.Union([
  /** The pane opened on the line; `seq` is the reader's place it marks. */
  Schema.TaggedStruct('Landed', { seq: Schema.Number }),
  /** The thread opened with nothing new: the row stays away. */
  Schema.TaggedStruct('NothingNew', {}),
  Schema.TaggedStruct('Scrolled', { dividerAbove: Schema.Boolean }),
  /** New messages arrived while this panel is in view and its window focused: the recap is read again. */
  Schema.TaggedStruct('Grew', {}),
  /** J pressed in this panel (or on the page, for the first panel). */
  Schema.TaggedStruct('PressedJump', {}),
])
export type LandingReport = typeof LandingReport.Type

/** Room left above the line, so the last read message peeks in. */
const peek = 48

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]') !== null)

export const Landing = Mount.makeStream('CatchUpLanding', { args: { jump: Schema.NullOr(Jump) } }, (element: Element, initial, changes) =>
  Stream.callback<LandingReport>(queue =>
    Effect.gen(function* () {
      const panel = element.closest('[data-thread-panel]') ?? element.ownerDocument.body
      const scroller = panel.querySelector<HTMLElement>('[id^="thread-scroll"]')
      if (scroller === null) return yield* Effect.never
      const report = (message: LandingReport) => {
        Queue.offerUnsafe(queue, message)
      }
      let landed = false
      let quiet = false
      let jumped = initial.jump?.at ?? 0
      let counted = 0
      let last: boolean | null = null

      const divider = () => scroller.querySelector<HTMLElement>('[data-part="since"]')
      const messageCount = () => scroller.querySelectorAll('[data-message-id]').length
      const toDivider = () => {
        const line = divider()
        if (line === null) return
        scroller.scrollBy({ top: line.getBoundingClientRect().top - scroller.getBoundingClientRect().top - peek })
      }
      const where = () => {
        const line = divider()
        const dividerAbove = line !== null && line.getBoundingClientRect().bottom < scroller.getBoundingClientRect().top
        if (dividerAbove === last) return
        last = dividerAbove
        report({ _tag: 'Scrolled', dividerAbove })
      }
      const visible = () => element.ownerDocument.visibilityState === 'visible' && element.ownerDocument.hasFocus()
      const grow = () => {
        const count = messageCount()
        if (count === counted || !visible()) return
        counted = count
        report({ _tag: 'Grew' })
      }
      const land = () => {
        if (landed || scroller.getAttribute('data-seen') !== 'read' || messageCount() === 0) return
        landed = true
        counted = messageCount()
        const line = divider()
        quiet = line === null
        if (line === null) return report({ _tag: 'NothingNew' })
        report({ _tag: 'Landed', seq: Number(line.getAttribute('data-seq') ?? '0') })
        where()
      }
      // A thread that opened with nothing new gets its line later when replies came while the page was hidden.
      const lateLine = () => {
        const line = divider()
        if (!quiet || line === null) return false
        quiet = false
        report({ _tag: 'Landed', seq: Number(line.getAttribute('data-seq') ?? '0') })
        where()
        return true
      }
      const onMutation = () => {
        if (!landed) return land()
        if (!lateLine()) grow()
      }
      const onKey = (event: KeyboardEvent) => {
        if (event.key !== 'j' || event.metaKey || event.ctrlKey || event.altKey || editable(event.target)) return
        const active = element.ownerDocument.activeElement
        const mine =
          active !== null && active !== element.ownerDocument.body
            ? panel.contains(active)
            : element.ownerDocument.querySelector('[data-thread-panel]') === panel
        if (mine) report({ _tag: 'PressedJump' })
      }

      const observer = new MutationObserver(onMutation)
      observer.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-seen'] })
      scroller.addEventListener('scroll', where, { passive: true })
      element.ownerDocument.addEventListener('keydown', onKey)
      element.ownerDocument.addEventListener('visibilitychange', grow)
      window.addEventListener('focus', grow)
      land()

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer.disconnect()
          scroller.removeEventListener('scroll', where)
          element.ownerDocument.removeEventListener('keydown', onKey)
          element.ownerDocument.removeEventListener('visibilitychange', grow)
          window.removeEventListener('focus', grow)
        }),
      )

      yield* changes.pipe(
        Stream.runForEach(next =>
          Effect.sync(() => {
            if (next.jump === null || next.jump.at === jumped) return
            jumped = next.jump.at
            toDivider()
          }),
        ),
      )
      return yield* Effect.never
    }),
  ),
)
