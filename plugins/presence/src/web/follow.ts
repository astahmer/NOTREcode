import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Option, Queue, Stream } from 'effect'
import { presenceWhereabouts } from '../contracts/views.ts'

/**
 * Follow mode (M2, D2/D3): the focused thread panel tracks where one participant is. Loaded with the first follow,
 * never with the page. Figma's observation mode, Zed's and Live Share's follow: the follower's own key, wheel or press
 * stops it at once; the follower's layout is never touched (the shell switches the focused tab's thread only). On a
 * touch screen (M22) a thumb resting or nudging the page is not yet "acting for itself": only a deliberate scroll (past
 * `touchScrollPx`) or a tap stops it.
 */

/**
 * What follow mode hears, as data the shell turns into its own messages: this module imports nothing of the shell, which
 * loads it with the first follow.
 */
export type FollowHeard =
  | { readonly _tag: 'Moved'; readonly thread: string | null; readonly panel: string | null; readonly anchor: string | null }
  | { readonly _tag: 'Stopped' }

const stopped: FollowHeard = { _tag: 'Stopped' }

/** The inputs that are the follower acting for itself: anything but a programmatic scroll. A touch is judged by `touchEnds`. */
const ownInputs = ['keydown', 'wheel', 'pointerdown'] as const

/** The touch inputs, read as one gesture from the finger down to the finger up. */
const touchInputs = ['touchstart', 'touchmove', 'touchend'] as const

/** How far a finger must scroll the page (vertically, in CSS px) before a touch follower is taken to read on their own. */
const touchScrollPx = 80

/** How far a finger may drift and still be a tap: a tap is a press, and a press stops following, as a click does. */
const tapSlopPx = 10

/** A touch so far: how far the finger moved from where it went down, and whether it lifted. */
type TouchGesture = { readonly dx: number; readonly dy: number; readonly ended: boolean }

/**
 * Whether a touch gesture ends following (M22): a scroll past `touchScrollPx` does, at once; a tap (lifted within
 * `tapSlopPx`) does; a thumb that rests, nudges or scrolls a little and lifts keeps following.
 */
const touchEnds = (gesture: TouchGesture): boolean => (gesture.ended ? Math.hypot(gesture.dx, gesture.dy) <= tapSlopPx : Math.abs(gesture.dy) > touchScrollPx)

/** A press made by a finger: the touch listeners judge it as a gesture, not as a press. */
const byFinger = (event: Event) => typeof PointerEvent !== 'undefined' && event instanceof PointerEvent && event.pointerType === 'touch'

/** The finger of a touch event: the one down, or for a lift the one that lifted. */
const fingerOf = (event: Event) => {
  if (typeof TouchEvent === 'undefined' || !(event instanceof TouchEvent)) return undefined
  return (event.type === 'touchend' ? event.changedTouches : event.touches)[0]
}

/**
 * Whether an input ends following: Escape always does; a press or key on a follow control (an avatar, the frame's Stop,
 * marked `data-follow-control`) does not, since that control decides itself — another avatar follows them instead, the
 * followed one's second press stops; anything else is the follower acting for itself (Figma, tldraw).
 */
const endsFollow = (event: Event, target: EventTarget | null): boolean => {
  if (event instanceof KeyboardEvent && event.key === 'Escape') return true
  return !(target instanceof Element && target.closest('[data-follow-control]') !== null)
}

/** Where a finger went down, and on what: a touch is judged from there. */
type FingerDown = { x: number; y: number; target: EventTarget | null; on: boolean }

const interrupted = Stream.callback<FollowHeard>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const stop = (event: Event) => {
        if (!byFinger(event) && endsFollow(event, event.target)) Queue.offerUnsafe(queue, stopped)
      }
      const down: FingerDown = { x: 0, y: 0, target: null, on: false }
      const touch = (event: Event) => {
        const finger = fingerOf(event)
        if (finger === undefined) return
        if (event.type === 'touchstart') {
          Object.assign(down, { x: finger.clientX, y: finger.clientY, target: event.target, on: true })
          return
        }
        if (!down.on) return
        const ended = event.type === 'touchend'
        if (ended) down.on = false
        // Judged where the finger went down: a scroll that starts on an avatar is still the avatar's own press.
        if (touchEnds({ dx: finger.clientX - down.x, dy: finger.clientY - down.y, ended }) && endsFollow(event, down.target)) Queue.offerUnsafe(queue, stopped)
      }
      for (const name of ownInputs) globalThis.addEventListener(name, stop, { capture: true, passive: true })
      for (const name of touchInputs) globalThis.addEventListener(name, touch, { capture: true, passive: true })
      return { stop, touch }
    }),
    listeners =>
      Effect.sync(() => {
        for (const name of ownInputs) globalThis.removeEventListener(name, listeners.stop, { capture: true })
        for (const name of touchInputs) globalThis.removeEventListener(name, listeners.touch, { capture: true })
      }),
  ),
).pipe(Stream.take(1))

/**
 * Where `participant` goes, as the shell's messages, and the follower's first own input, which ends it. An agent
 * followed from a thread (M38) names it, so the server follows that agent's runs there.
 */
const followStream = (participant: string, thread?: string) =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.succeed(
        Stream.merge(
          client.stream(presenceWhereabouts, thread === undefined ? { participant } : { participant, thread }).pipe(
            Stream.map((where): FollowHeard => ({
              _tag: 'Moved',
              thread: where.thread,
              panel: where.focus?.panel ?? null,
              anchor: where.focus?.anchor ?? null,
            })),
            // A follow the server refuses or drops ends like an own input: the frame goes.
            Stream.catch(() => Stream.make(stopped)),
          ),
          interrupted,
        ),
      ),
    ),
  )

/** The row of `messageId` in the focused thread, once it is drawn (a thread just switched to is still loading). */
const rowOf = (messageId: string) => {
  const scroller = document.getElementById('thread-scroll')
  return scroller === null ? null : scroller.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
}

const drawn = (messageId: string) =>
  Effect.callback<Element>(resume => {
    const found = rowOf(messageId)
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const row = rowOf(messageId)
      if (row === null) return
      observer.disconnect()
      resume(Effect.succeed(row))
    })
    observer.observe(document.body, { subtree: true, childList: true })
    return Effect.sync(() => observer.disconnect())
  })

/** Scrolls the followed message to the top of the focused thread, as the person followed sees it there. */
const revealFollowed = (messageId: string) =>
  drawn(messageId).pipe(
    // A row that never comes (history trimmed, the thread failed to load) gives up rather than waiting for ever.
    Effect.timeoutOption('5 seconds'),
    Effect.map(Option.map(row => row.scrollIntoView({ block: 'start' }))),
    Effect.asVoid,
  )

/** Follow mode's parts: what it hears, which inputs end it (a touch by its gesture), and the scroll to the followed message. */
export class Follow {
  static readonly track = followStream
  static readonly ends = endsFollow
  static readonly touchEnds = touchEnds
  static readonly touchScrollPx = touchScrollPx
  /** The follower's first own input, as `Stopped`: the half of `track` that never asks the server. */
  static readonly interrupted = interrupted
  static readonly reveal = revealFollowed
}
