import { Duration, Effect, Fiber, Queue, Stream } from 'effect'
import { boundOf, fan, pickAt, type QuickAction } from './quick-actions.ts'
import { ShellMessage } from './shell-model.ts'

/**
 * The phone corner button's press-and-hold fan: a lazy chunk of its own, fetched as the phone layout subscribes, so
 * the entry pays for neither the gesture nor the dismiss listeners.
 */

/** The press a hold turned into is not also a tap: the click (and Android's menu) that follow it are dropped. */
const swallowRelease = () => {
  const swallow = (event: Event) => {
    if (!event.isTrusted) return
    event.preventDefault()
    event.stopPropagation()
    document.removeEventListener(event.type, swallow, { capture: true })
  }
  document.addEventListener('click', swallow, { capture: true })
  document.addEventListener('contextmenu', swallow, { capture: true })
  globalThis.setTimeout(() => {
    document.removeEventListener('click', swallow, { capture: true })
    document.removeEventListener('contextmenu', swallow, { capture: true })
  }, 1_000)
}

type GestureEvent = { readonly kind: 'pointer'; readonly event: PointerEvent } | { readonly kind: 'hold'; readonly pointerId: number }

interface Pressed {
  readonly pointerId: number
  readonly centreX: number
  readonly centreY: number
  readonly count: number
  readonly bound: ReadonlyArray<QuickAction>
  readonly startX: number
  readonly startY: number
  held: boolean
  hovered: number
  timer: Fiber.Fiber<void> | undefined
}

const pointerTypes = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const

/**
 * The fan's pointer gesture on `#phone-nav-new`: a primary press held for `fan.holdMs` within `fan.slop` opens it;
 * while held, moving hovers the nearest bubble and releasing on one runs it; releasing anywhere else closes the fan.
 * With fewer than two bound actions the button is a plain button.
 */
export const quickPress: Stream.Stream<ShellMessage> = Stream.callback<ShellMessage>(output =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<GestureEvent>()
    const offer = (event: PointerEvent) => {
      Queue.offerUnsafe(events, { kind: 'pointer', event })
    }
    for (const type of pointerTypes) document.addEventListener(type, offer)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const type of pointerTypes) document.removeEventListener(type, offer)
      }),
    )

    let active: Pressed | undefined
    while (true) {
      const next = yield* Queue.take(events)
      if (next.kind === 'hold') {
        if (active === undefined || active.pointerId !== next.pointerId || active.held) continue
        active.held = true
        active.timer = undefined
        swallowRelease()
        globalThis.navigator.vibrate?.(10)
        yield* Queue.offer(output, ShellMessage.OpenedQuickActions({ from: 'press' }))
        continue
      }
      const event = next.event
      if (event.type === 'pointerdown') {
        if (active !== undefined || event.button !== 0) continue
        const button = event.target instanceof Element ? event.target.closest<HTMLElement>('#phone-nav-new') : null
        if (button === null) continue
        const count = Number(button.dataset['quickCount'] ?? '')
        if (!(count >= 2)) continue
        const bound = boundOf((button.dataset['quickActions'] ?? '').split(' ').filter(id => id !== ''))
        if (bound.length < 2) continue
        const box = button.getBoundingClientRect()
        if (typeof button.setPointerCapture === 'function') {
          try {
            button.setPointerCapture(event.pointerId)
          } catch {
            // A pointer that is already gone: the document still hears its moves.
          }
        }
        const pressed: Pressed = {
          pointerId: event.pointerId,
          centreX: box.left + box.width / 2,
          centreY: box.top + box.height / 2,
          count: Math.min(count, bound.length),
          bound,
          startX: event.clientX,
          startY: event.clientY,
          held: false,
          hovered: -1,
          timer: undefined,
        }
        pressed.timer = yield* Effect.forkScoped(
          Effect.sleep(Duration.millis(fan.holdMs)).pipe(Effect.andThen(Queue.offer(events, { kind: 'hold', pointerId: event.pointerId })), Effect.asVoid),
        )
        active = pressed
        continue
      }
      if (active === undefined || active.pointerId !== event.pointerId) continue
      if (!active.held) {
        if (event.type === 'pointermove' && Math.hypot(event.clientX - active.startX, event.clientY - active.startY) <= fan.slop) continue
        // A lift, a cancel or a drag past the slop before the hold: a tap or a scroll, left to the element.
        if (active.timer !== undefined) yield* Fiber.interrupt(active.timer)
        active = undefined
        continue
      }
      if (event.type === 'pointermove') {
        const pick = pickAt(active.count, event.clientX - active.centreX, event.clientY - active.centreY)
        const index = typeof pick === 'number' ? pick : -1
        if (index === active.hovered) continue
        active.hovered = index
        yield* Queue.offer(output, ShellMessage.HoveredQuickAction({ index }))
        continue
      }
      if (event.type === 'pointercancel') {
        active = undefined
        yield* Queue.offer(output, ShellMessage.ClosedQuickActions())
        continue
      }
      const pick = pickAt(active.count, event.clientX - active.centreX, event.clientY - active.centreY)
      const action = typeof pick === 'number' ? active.bound[pick] : undefined
      active = undefined
      // Lifting the finger always ends the fan: on a bubble it runs that action, anywhere else it closes.
      yield* Queue.offer(output, action === undefined ? ShellMessage.ClosedQuickActions() : ShellMessage.RanQuickAction({ action }))
    }
  }),
)

/** Everything that closes an open fan besides a pick: a scrim tap is the view's own, these are the page's. */
export const quickDismiss: Stream.Stream<ShellMessage> = Stream.callback<ShellMessage>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const close = () => void Queue.offerUnsafe(queue, ShellMessage.ClosedQuickActions())
      const visibility = () => {
        if (document.visibilityState === 'hidden') close()
      }
      const key = (event: KeyboardEvent) => {
        if (event.key === 'Escape') close()
      }
      globalThis.addEventListener('blur', close)
      document.addEventListener('visibilitychange', visibility)
      document.addEventListener('scroll', close, { capture: true, passive: true })
      globalThis.addEventListener('resize', close)
      document.addEventListener('keydown', key)
      return () => {
        globalThis.removeEventListener('blur', close)
        document.removeEventListener('visibilitychange', visibility)
        document.removeEventListener('scroll', close, { capture: true })
        globalThis.removeEventListener('resize', close)
        document.removeEventListener('keydown', key)
      }
    }),
    remove => Effect.sync(remove),
  ).pipe(Effect.andThen(Effect.never)),
)
