import { followingAttribute } from '@notrecode/web-plugin/page-focus'
import { Duration, Effect, Queue, Stream } from 'effect'

/**
 * What the watching chip reads from the page it is drawn in: who the page follows (the shell writes it on `<html>`),
 * where this tab is in the thread it draws, whether the tab is shown, and how a message is named by its place. Outside a
 * page (a scene, a server render) every read answers "nothing" and every change never comes.
 */

const page = () => (typeof globalThis.document === 'undefined' ? undefined : globalThis.document)

/** Who the page follows now: a participant id or `run:<id>`, `''` for nobody. */
const followingNow = (): string => page()?.documentElement.getAttribute(followingAttribute) ?? ''

/**
 * Who the page follows now, then each change. The value at subscription comes too, since it may have changed after a
 * mount's own read (`followingNow`); a reader ignores a value equal to its own.
 */
const followingChanges = Stream.callback<string>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const read = () => Queue.offerUnsafe(queue, followingNow())
      const observer = new MutationObserver(read)
      const root = page()?.documentElement
      if (root !== undefined) observer.observe(root, { attributes: true, attributeFilter: [followingAttribute] })
      read()
      return observer
    }),
    observer => Effect.sync(() => observer.disconnect()),
  ),
).pipe(Stream.changes)

/**
 * Where this tab is: the topmost message whose bottom passed the scroller's top, or the replay's playhead. Read once per
 * heartbeat rather than per scroll: a heartbeat is what carries it. A hidden tab publishes nothing.
 */
const focusNow = () => {
  const document = page()
  if (document === undefined || document.visibilityState !== 'visible') return { panel: 'thread', anchor: null }
  const scroller = [...document.querySelectorAll('[id^="thread-scroll"]')].find(element => element.getClientRects().length > 0)
  if (scroller === undefined) return { panel: 'thread', anchor: null }
  const playhead = scroller.closest('[data-thread-panel]')?.querySelector('[data-replay-at]')?.getAttribute('data-replay-at') ?? ''
  if (playhead !== '') return { panel: 'replay', anchor: playhead }
  const top = scroller.getBoundingClientRect().top
  const row = [...scroller.querySelectorAll('[data-message-id]')].find(element => element.getBoundingClientRect().bottom > top + 1)
  const anchor = row?.getAttribute('data-message-id') ?? ''
  return { panel: 'thread', anchor: anchor === '' ? null : anchor }
}

/**
 * A message as a reader names it (Google Docs and Figma name a place, never a key): its position among the messages
 * this page draws, `an earlier message` for one scrolled out of the loaded history.
 */
const messagePlace = (anchor: string): string => {
  const document = page()
  const ids =
    document === undefined
      ? []
      : [...new Set([...document.querySelectorAll('[id^="thread-scroll"] [data-message-id]')].map(row => row.getAttribute('data-message-id')))]
  const index = ids.indexOf(anchor)
  return index === -1 ? 'an earlier message' : `message ${String(index + 1)}`
}

/** The tab hiding (or the page unloading) and showing again, as `hidden: true | false` each time it flips. */
const tabVisibility = Stream.callback<boolean>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const document = page()
      const onVisibility = () => Queue.offerUnsafe(queue, document?.visibilityState === 'hidden')
      const onPageHide = () => Queue.offerUnsafe(queue, true)
      document?.addEventListener('visibilitychange', onVisibility)
      globalThis.addEventListener?.('pagehide', onPageHide)
      return { onVisibility, onPageHide }
    }),
    listeners =>
      Effect.sync(() => {
        page()?.removeEventListener('visibilitychange', listeners.onVisibility)
        globalThis.removeEventListener?.('pagehide', listeners.onPageHide)
      }),
  ),
)

/** A thread's scroller, the element whose scroll moves a reader from message to message. */
const isThreadScroller = (target: EventTarget | null) => target instanceof Element && target.id.startsWith('thread-scroll')

/** When a thread's scroller last scrolled, on the page's clock; one listener for the page, put on at the first read. */
const scrollClock = { last: Number.NEGATIVE_INFINITY, listening: false }

/** How long after its last scroll event a scroller still counts as scrolling (a wheel's events come about every 16 ms). */
const scrollQuietMillis = 200

/** This page is scrolling a thread now: a reading mark landing on a row then appears still instead of fading in. */
const scrollingNow = (): boolean => {
  const document = page()
  if (document === undefined) return false
  if (!scrollClock.listening) {
    scrollClock.listening = true
    document.addEventListener(
      'scroll',
      event => {
        if (isThreadScroller(event.target)) scrollClock.last = globalThis.performance.now()
      },
      { capture: true, passive: true },
    )
  }
  return globalThis.performance.now() - scrollClock.last < scrollQuietMillis
}

/** How long a scroll must rest before this tab's place is told: a reader skimming past messages is not on each of them. */
const settleMillis = 700

/**
 * This tab's place each time it changes once a scroll rests (`settleMillis`), so the reader's mark follows them within
 * a second instead of at the next heartbeat, and never jumps along every message a fast scroll passes.
 */
const placeSettles = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onScroll = (event: Event) => {
        if (isThreadScroller(event.target)) Queue.offerUnsafe(queue, undefined)
      }
      page()?.addEventListener('scroll', onScroll, { capture: true, passive: true })
      return onScroll
    }),
    onScroll => Effect.sync(() => page()?.removeEventListener('scroll', onScroll, { capture: true })),
  ),
).pipe(
  Stream.debounce(Duration.millis(settleMillis)),
  Stream.map(() => focusNow()),
  Stream.changesWith((a, b) => a.panel === b.panel && a.anchor === b.anchor),
)

/** A tab's own lease name: two tabs of one person are two sessions of one watcher. */
const newSession = (): string => {
  const bytes = new Uint8Array(8)
  globalThis.crypto.getRandomValues(bytes)
  return `web-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
}

export const PageReads = { followingNow, followingChanges, focusNow, messagePlace, tabVisibility, newSession, scrollingNow, placeSettles }
