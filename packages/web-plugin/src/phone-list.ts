import { Component, Mount } from '@effect/ui'
import { Effect, Schema, Stream } from 'effect'
import { pageSettings } from './page-settings.ts'
import { ScrollPlace } from './scroll-place.ts'

/** Change the order of whole groups and their rows together, including the order walked by the keyboard. */
export const phoneRows = <A>(rows: ReadonlyArray<A>, bottom: boolean) => (bottom ? rows.toReversed() : rows)

export const phoneListOrder = Stream.suspend(() => {
  const media = globalThis.matchMedia?.('(max-width: 767px)')
  if (!media) return Stream.make(false)
  const widths = Stream.concat(Stream.make(media.matches), Stream.fromEventListener<Event>(media, 'change').pipe(Stream.map(() => media.matches)))
  return Stream.zipLatest(widths, pageSettings.of().follow(['web.newestAtBottom'])).pipe(Stream.map(([phone, [setting]]) => phone && setting !== false))
})

/**
 * Follow the newest edge until a person scrolls away. Like the timeline, measure the same row on both sides
 * of a change and move only by the distance the browser left over. A keyed row may get a new DOM node.
 * A box that scrolls from its end (`column-reverse`, whose rows may also be placed by `order`) counts its offset
 * from the bottom, and its rows need not stand in the order they are drawn. Mount it only on a box whose newest rows
 * sit at the bottom: a list in reading order keeps its place by itself, and leaving the order takes the box to its top.
 */
export const KeepListPlace = Mount.make('KeepListPlace', { args: { attribute: Schema.String, scope: Schema.String } }, (box: HTMLElement, initial, changes) =>
  Effect.gen(function* () {
    let order = initial
    // A bounded result window can drop its first row on refresh. Keep the other visible rows too.
    const anchors = new Map<string, number>()
    // The scroll a correction writes is told at once (`ScrollPlace`): it must not take the place being kept.
    let correcting = false
    // The content height the place was taken at: a scroll that comes with another height was made by the layout.
    let height = 0
    const rows = () => box.querySelectorAll('[' + order.attribute + ']')
    const fromEnd = () => getComputedStyle(box).flexDirection === 'column-reverse'
    const atNewest = () => (fromEnd() ? box.scrollTop >= -1 : box.scrollHeight - box.clientHeight - box.scrollTop <= 1)
    const atOldest = () => (fromEnd() ? box.scrollTop <= box.clientHeight - box.scrollHeight + 1 : box.scrollTop <= 1)
    const remember = () => {
      anchors.clear()
      height = box.scrollHeight
      if (atNewest()) return
      const bounds = box.getBoundingClientRect()
      for (const row of rows()) {
        const rect = row.getBoundingClientRect()
        const key = row.getAttribute(order.attribute)
        // The first row of a key is the one `restore` measures again.
        if (key !== null && !anchors.has(key) && rect.top < bounds.bottom && rect.bottom > bounds.top && rect.height) anchors.set(key, rect.top)
      }
    }
    const restore = () => {
      if (!box.clientHeight) return
      if (anchors.size === 0) ScrollPlace.to(box, fromEnd() ? 0 : box.scrollHeight)
      else {
        for (const row of rows()) {
          const top = anchors.get(row.getAttribute(order.attribute) ?? '')
          if (top === undefined) continue
          const delta = row.getBoundingClientRect().top - top
          if (Math.abs(delta) > 0.5) {
            correcting = true
            ScrollPlace.by(box, delta)
            correcting = false
            // At the end of its room (a page tail that leaves before the older rows come) the box cannot move all of it
            // yet: the place is kept until the rows that make room arrive.
            if (Math.abs(row.getBoundingClientRect().top - top) > 0.5) return
          }
          break
        }
      }
      remember()
    }
    const onScroll = () => {
      if (correcting) return
      // Content that shrinks under a reader at the oldest end pins the box to its new end, and the browser tells that
      // scroll later: it is not a place the person chose, so the place is restored, not taken.
      if (anchors.size > 0 && box.scrollHeight !== height && atOldest()) restore()
      else remember()
    }
    const observer = new MutationObserver(restore)
    const sizes = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(restore)
    const stop = () => {
      observer.disconnect()
      sizes?.disconnect()
      box.removeEventListener('scroll', onScroll)
    }
    const start = () => {
      // A notice over or under the box moves it on the screen too: the rows read stay where the eye left them.
      observer.observe(box.parentElement ?? box, { childList: true, subtree: true })
      sizes?.observe(box)
      box.addEventListener('scroll', onScroll)
      restore()
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        stop()
        ScrollPlace.to(box, 0)
      }),
    )
    start()
    yield* Stream.runForEach(changes, next =>
      Effect.sync(() => {
        if (next.scope === order.scope && next.attribute === order.attribute) return
        stop()
        anchors.clear()
        order = next
        start()
      }),
    )

    return Component.noop
  }),
)
