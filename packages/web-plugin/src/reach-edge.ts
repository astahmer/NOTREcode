import { Mount } from '@effect/ui'
import { Effect, Queue, Schema, Stream } from 'effect'

/**
 * How far ahead every paged list reads its next page (owner round 21, item 2): while its loaded end is still two of its
 * screens away, so a reader scrolling at any normal pace never meets a "Loading…" row. The one rule for the VCS graph,
 * the thread list, the timeline's earlier messages and any list that pages on scroll.
 */
export const prefetchScreens = 2

/** The nearest ancestor that scrolls vertically: the box the margin is measured in (the viewport when there is none). */
const scrollBox = (node: Element): Element | null => {
  for (let parent = node.parentElement; parent !== null; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return parent
  }
  return null
}

/**
 * The frame after the node was drawn. A mount runs in the middle of a draw, maybe before its node joins the page, and
 * finding the scroll box lays the page out: rows half replaced, a scroller would move or clamp its offset to them.
 */
const drawn = Effect.callback<void>(resume => {
  const handle = requestAnimationFrame(() => resume(Effect.void))
  return Effect.sync(() => cancelAnimationFrame(handle))
})

/**
 * Says when a list's loaded edge comes within `screens` (default `prefetchScreens`) of its scroll box: an observer on a
 * sentinel drawn at that edge (`end` below the last row, `start` above the first, as a timeline that reads older pages
 * upwards). A list whose flick carries further passes its own `screens`, leaving the shared rule for the others. An
 * observer reports a change of reach, not reach itself: key the sentinel by what is loaded (the count, the oldest row),
 * so each page mounts a fresh observer that reports at once when the page that arrived still leaves the edge in reach.
 * A list that would otherwise read page after page by itself passes `untilScroll`: the edge is then read only while it
 * is really in view, and the first scroll of its box (the window when there is none) puts the usual read-ahead back,
 * on a fresh observer that reports at once if the edge is in reach. Without `untilScroll` nothing changes.
 */
export const ReachEdge = Mount.makeStream(
  'ReachEdge',
  {
    args: {
      edge: Schema.Literals(['start', 'end']),
      screens: Schema.optionalKey(Schema.Number),
      untilScroll: Schema.optionalKey(Schema.Boolean),
    },
  },
  (node: Element, { edge, screens, untilScroll }) =>
    Stream.callback<void>(queue =>
      drawn.pipe(
        Effect.andThen(
          Effect.acquireRelease(
            Effect.sync(() => {
              const ahead = `${(screens ?? prefetchScreens) * 100}%`
              const box = scrollBox(node)
              const margin = (ahead: string) => (edge === 'end' ? `0px 0px ${ahead} 0px` : `${ahead} 0px 0px 0px`)
              const observed = (rootMargin: string) =>
                new IntersectionObserver(
                  entries => {
                    if (entries.some(entry => entry.isIntersecting)) Queue.offerUnsafe(queue, undefined)
                  },
                  { root: box, rootMargin },
                )
              let observer = observed(untilScroll === true ? '0px' : margin(ahead))
              observer.observe(node)
              const target: EventTarget = box ?? globalThis
              const capture = box === null
              const onScroll = () => {
                target.removeEventListener('scroll', onScroll, capture)
                observer.disconnect()
                observer = observed(margin(ahead))
                observer.observe(node)
              }
              if (untilScroll === true) target.addEventListener('scroll', onScroll, { capture, passive: true })
              return () => {
                target.removeEventListener('scroll', onScroll, capture)
                observer.disconnect()
              }
            }),
            dispose => Effect.sync(dispose),
          ),
        ),
        Effect.andThen(Effect.never),
      ),
    ),
)

const onScreen = (node: Element, rootMargin: string) =>
  Stream.callback<boolean>(queue =>
    drawn.pipe(
      Effect.andThen(
        Effect.acquireRelease(
          Effect.sync(() => {
            const observer = new IntersectionObserver(
              entries => {
                const last = entries.at(-1)
                if (last !== undefined) Queue.offerUnsafe(queue, last.isIntersecting)
              },
              { root: scrollBox(node), rootMargin },
            )
            observer.observe(node)
            return observer
          }),
          observer => Effect.sync(() => observer.disconnect()),
        ),
      ),
      Effect.andThen(Effect.never),
    ),
  )

/**
 * Whether an element is on screen or within one screen of it, each time that changes: what is worth reading before the
 * reader gets there. It starts the frame after the element was drawn, so it never precedes what the page shows first.
 */
export const NearView = Mount.makeStream('NearView', { args: { visibleOnly: Schema.optionalKey(Schema.Boolean) } }, (node: Element, { visibleOnly }) =>
  onScreen(node, visibleOnly ? '0px' : '100% 0px'),
)

/** Long enough to read a line, so one scrolled past does not count. */
const readingTime = '2 seconds'

/**
 * Says `id` once a person had an element on screen long enough to read it. A page a program drives never says so: an agent
 * looking at a list must not mark it read for its owner.
 */
export const SeenView = Mount.makeStream('SeenView', { args: { id: Schema.String } }, (node: Element, { id }) =>
  globalThis.navigator.webdriver
    ? Stream.empty
    : onScreen(node, '0px').pipe(Stream.switchMap(visible => (visible ? Stream.fromEffect(Effect.as(Effect.sleep(readingTime), id)) : Stream.empty))),
)
