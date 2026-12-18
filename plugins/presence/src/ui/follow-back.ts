import { focusedThreadAttribute, followingAttribute } from '@notrecode/web-plugin/page-focus'
import { Duration, Effect, Match, Queue, Stream } from 'effect'

/**
 * Back to where I was (M22): when a follow starts, the page remembers the follower's own place (the thread, the message
 * at the top of it, the scroll), and when the follow stops, whatever stopped it (the follower's own input, the person
 * followed hiding or leaving, the presentation ending), it offers "← Back to where I was" for 10 s (`back-chip.ts`).
 * Figma's and tldraw's follow leave the follower where the followed one was; Google Docs' jump-to-cursor has no way back:
 * this is that way back. Client memory only, never sent: a reload forgets it.
 *
 * The place is read when a follow control is pressed, before Here now's press opens the person's thread and only then
 * starts following (`thread.open` comes first), so the page is still where the follower was.
 */

/** Where the follower was: the thread, its topmost message in sight, and the scroller's offset for a thread with none. */
export type BackPlace = { readonly thread: string; readonly messageId: string | null; readonly scrollTop: number }

/** The offer to go back: to `place`, drawn in `shownIn`'s thread view (where the follow left the page), numbered by `id`. */
export type BackOffer = { readonly place: BackPlace; readonly shownIn: string; readonly id: number }

/** What the page remembers: who it follows, the place saved when that began, a fresh press's place, and the offer up. */
export type BackMemory = {
  readonly following: string
  readonly saved: BackPlace | null
  readonly pressed: { readonly place: BackPlace; readonly at: number } | null
  readonly offer: BackOffer | null
  readonly offers: number
}

/** What the memory hears: a follow control pressed, who the page follows changing, an offer taken or dismissed. */
export type BackHeard =
  | { readonly _tag: 'Pressed'; readonly place: BackPlace | null; readonly at: number }
  | { readonly _tag: 'Following'; readonly who: string; readonly place: BackPlace | null; readonly focused: string; readonly at: number }
  | { readonly _tag: 'Closed'; readonly id: number }

/** How long a follow control's press stays the place to go back to: the follow it starts comes within a moment. */
const pressMillis = 5_000

/** How long the offer stays up (owner ask): long enough to read and reach, short enough not to linger. */
const offerMillis = 10_000

const empty: BackMemory = { following: '', saved: null, pressed: null, offer: null, offers: 0 }

/**
 * The memory's one rule. A follow beginning saves the place a fresh press read, or failing that the place now; following
 * someone else instead keeps the first place (the way back is to where the follower was, not to the last person); the
 * follow ending offers the saved place in the thread the page is on, and a new follow takes the offer down.
 */
const next = (memory: BackMemory, heard: BackHeard): BackMemory =>
  Match.valueTags(heard, {
    Pressed: pressed => (memory.following !== '' || pressed.place === null ? memory : { ...memory, pressed: { place: pressed.place, at: pressed.at } }),
    Closed: closed => (memory.offer?.id === closed.id ? { ...memory, offer: null } : memory),
    Following: following => {
      if (following.who === memory.following) return memory
      if (following.who !== '') {
        if (memory.following !== '') return { ...memory, following: following.who }
        const fresh = memory.pressed !== null && following.at - memory.pressed.at <= pressMillis ? memory.pressed.place : null
        return { ...memory, following: following.who, saved: fresh ?? following.place, pressed: null, offer: null }
      }
      const offers = memory.offers + 1
      const offer = memory.saved === null || following.focused === '' ? null : { place: memory.saved, shownIn: following.focused, id: offers }
      return { following: '', saved: null, pressed: null, offer, offers }
    },
  })

const page = () => (typeof globalThis.document === 'undefined' ? undefined : globalThis.document)

/** The thread the page's chrome acts on now, `''` for none. */
const focusedNow = () => page()?.documentElement.getAttribute(focusedThreadAttribute) ?? ''

/** Where the focused thread's view is now: its topmost message in sight and its scroll; null with no thread in sight. */
const placeNow = (): BackPlace | null => {
  const document = page()
  const thread = focusedNow()
  if (document === undefined || thread === '') return null
  const shown = (element: Element) => element.getClientRects().length > 0
  const panel = [...document.querySelectorAll(`[data-thread-panel="${CSS.escape(thread)}"]`)].find(shown)
  const scroller = [...(panel ?? document).querySelectorAll('[id^="thread-scroll"]')].find(shown)
  if (scroller === undefined) return { thread, messageId: null, scrollTop: 0 }
  const top = scroller.getBoundingClientRect().top
  const row = [...scroller.querySelectorAll('[data-message-id]')].find(element => element.getBoundingClientRect().bottom > top + 1)
  const messageId = row?.getAttribute('data-message-id') ?? ''
  return { thread, messageId: messageId === '' ? null : messageId, scrollTop: scroller.scrollTop }
}

/** The page's one memory and who listens to its offer; wired at the first listener and for the page's life. */
const live = { memory: empty, listeners: new Set<(offer: BackOffer | null) => void>(), wired: false }

const hear = (heard: BackHeard) => {
  const before = live.memory.offer
  live.memory = next(live.memory, heard)
  if (live.memory.offer !== before) for (const listener of live.listeners) listener(live.memory.offer)
}

/** A press or key on a follow control (an avatar, Here now's eye, Present's Follow): the place to go back to, read now. */
const onControl = (event: Event) => {
  if (!(event.target instanceof Element) || event.target.closest('[data-follow-control]') === null) return
  hear({ _tag: 'Pressed', place: placeNow(), at: globalThis.performance.now() })
}

const wire = () => {
  const document = page()
  if (live.wired || document === undefined) return
  live.wired = true
  live.memory = { ...live.memory, following: document.documentElement.getAttribute(followingAttribute) ?? '' }
  document.addEventListener('pointerdown', onControl, { capture: true, passive: true })
  document.addEventListener('keydown', onControl, { capture: true, passive: true })
  new MutationObserver(() =>
    hear({
      _tag: 'Following',
      who: document.documentElement.getAttribute(followingAttribute) ?? '',
      place: placeNow(),
      focused: focusedNow(),
      at: globalThis.performance.now(),
    }),
  ).observe(document.documentElement, { attributes: true, attributeFilter: [followingAttribute] })
}

/** The offer now, then each change: every thread view hears the same one and draws it only in its own thread. */
const offers = Stream.callback<BackOffer | null>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      wire()
      const listener = (offer: BackOffer | null) => Queue.offerUnsafe(queue, offer)
      live.listeners.add(listener)
      listener(live.memory.offer)
      return listener
    }),
    listener => Effect.sync(() => live.listeners.delete(listener)),
  ),
)

/** Takes the offer down everywhere: it was taken, it timed out, or the follower pressed elsewhere. */
const close = (id: number) => Effect.sync(() => hear({ _tag: 'Closed', id }))

/** The offer's 10 s, on the clock (a test's `TestClock`). */
const expiry = Stream.fromEffect(Effect.sleep(Duration.millis(offerMillis)))

/** The chip's own element: a press on it is the chip's, not a press elsewhere. */
const chipSelector = '[data-presence="back-chip"]'

/** Whether a press lands outside the chip, so it takes the offer down. */
const outside = (target: EventTarget | null) => !(target instanceof Element && target.closest(chipSelector) !== null)

/** A press anywhere but the chip, or Escape: the follower has moved on. Heard only while an offer is up. */
const pressedElsewhere = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onPress = (event: Event) => {
        if (outside(event.target)) Queue.offerUnsafe(queue, undefined)
      }
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') Queue.offerUnsafe(queue, undefined)
      }
      page()?.addEventListener('pointerdown', onPress, { capture: true, passive: true })
      page()?.addEventListener('keydown', onKey, { capture: true, passive: true })
      return { onPress, onKey }
    }),
    listeners =>
      Effect.sync(() => {
        page()?.removeEventListener('pointerdown', listeners.onPress, { capture: true })
        page()?.removeEventListener('keydown', listeners.onKey, { capture: true })
      }),
  ),
).pipe(Stream.take(1))

/** The scroller of `thread`'s view, once it is drawn (a thread just opened is still loading). */
const scrollerOf = (thread: string) =>
  Effect.callback<Element>(resume => {
    const find = () =>
      [...(page()?.querySelectorAll(`[data-thread-panel="${CSS.escape(thread)}"] [id^="thread-scroll"]`) ?? [])].find(
        element => element.getClientRects().length > 0,
      )
    const found = find()
    if (found !== undefined) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const scroller = find()
      if (scroller === undefined) return
      observer.disconnect()
      resume(Effect.succeed(scroller))
    })
    observer.observe(page()?.body ?? new DocumentFragment(), { subtree: true, childList: true, attributes: true })
    return Effect.sync(() => observer.disconnect())
  })

/** Puts a thread with no message to name back at its scroll; gives up rather than waiting for ever. */
const restoreScroll = (place: BackPlace) =>
  scrollerOf(place.thread).pipe(
    Effect.timeoutOption('5 seconds'),
    Effect.map(found => {
      if (found._tag === 'Some') found.value.scrollTop = place.scrollTop
    }),
    Effect.asVoid,
  )

/** Back to where I was: the page's memory of the follower's place, the offer each thread view draws, and its ways out. */
export class FollowBack {
  static readonly next = next
  static readonly empty = empty
  static readonly pressMillis = pressMillis
  static readonly offerMillis = offerMillis
  static readonly offers = offers
  static readonly close = close
  static readonly expiry = expiry
  static readonly outside = outside
  static readonly pressedElsewhere = pressedElsewhere
  static readonly restoreScroll = restoreScroll
  /** Hears as the page would (a test, without a shell writing `<html>`). */
  static readonly hear = hear
  static readonly placeNow = placeNow
}
