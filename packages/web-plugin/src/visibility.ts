import { Clock, Duration, Effect, Queue, Ref, Stream } from 'effect'

/**
 * Whether this page is in a tab the person is looking at (true outside a browser): a hidden tab keeps its streams open
 * but starts no new polls, so several open tabs do not multiply the server reads of the same status items and panels.
 */
const pageVisible = (): boolean => globalThis.document?.visibilityState !== 'hidden'

/** A `Stream.tick` that emits only while the page is visible: the first tick is immediate, as `Stream.tick`'s is. */
const visibleTick = (every: Duration.Input): Stream.Stream<void> => Stream.tick(every).pipe(Stream.filter(pageVisible))

/** Each time the person comes back to this page: its tab shown again or its window focused. Nothing outside a browser. */
export const pageShown: Stream.Stream<void> = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const shown = () => {
        if (pageVisible()) Queue.offerUnsafe(queue, undefined)
      }
      globalThis.document?.addEventListener('visibilitychange', shown)
      globalThis.addEventListener?.('focus', shown)
      return shown
    }),
    shown =>
      Effect.sync(() => {
        globalThis.document?.removeEventListener('visibilitychange', shown)
        globalThis.removeEventListener?.('focus', shown)
      }),
  ),
)

/** Whether the page is shown, now and at each change of its tab's visibility. Always shown outside a browser. */
const pageVisibility: Stream.Stream<boolean> = Stream.callback<boolean>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const changed = () => {
        Queue.offerUnsafe(queue, pageVisible())
      }
      Queue.offerUnsafe(queue, pageVisible())
      globalThis.document?.addEventListener('visibilitychange', changed)
      return changed
    }),
    changed => Effect.sync(() => globalThis.document?.removeEventListener('visibilitychange', changed)),
  ),
).pipe(Stream.changes)

/**
 * Follows `source` while the page is shown and ends it while the tab is hidden, following it anew when the person is
 * back: a pushed feed (a server stream) costs the server nothing for a background tab, as a hidden tab's polls do not.
 */
const whileVisible = <A, E, R>(source: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
  pageVisibility.pipe(Stream.switchMap(visible => (visible ? source : Stream.empty)))

const inputEvents = ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const

/** Each pointer, key or wheel input on this page. Nothing outside a browser. */
const pageInput: Stream.Stream<void> = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const input = () => {
        Queue.offerUnsafe(queue, undefined)
      }
      for (const event of inputEvents) globalThis.addEventListener?.(event, input, { passive: true })
      return input
    }),
    input =>
      Effect.sync(() => {
        for (const event of inputEvents) globalThis.removeEventListener?.(event, input)
      }),
  ),
)

/**
 * A poll's pace for someone watching: a tick every `every` while the person used the page in the last `idleAfter`, else
 * every `idleEvery`, back to `every` at their next input (a slow wait ends at once). Ticks only while the page is
 * visible; the first comes after one wait, not at once.
 */
const activeTick = (options: { readonly every: Duration.Input; readonly idleEvery: Duration.Input; readonly idleAfter: Duration.Input }): Stream.Stream<void> =>
  Stream.callback<void>(queue =>
    Effect.gen(function* () {
      const idleAfter = Duration.toMillis(Duration.fromInputUnsafe(options.idleAfter))
      const lastInput = yield* Ref.make(yield* Clock.currentTimeMillis)
      const woken = yield* Queue.sliding<void>(1)
      yield* pageInput.pipe(
        Stream.runForEach(() =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap(now => Ref.set(lastInput, now)),
            Effect.andThen(Queue.offer(woken, undefined)),
          ),
        ),
        Effect.forkScoped,
      )
      const wait = Effect.gen(function* () {
        const quiet = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastInput)) >= idleAfter
        if (!quiet) return yield* Effect.sleep(options.every)
        yield* Queue.clear(woken)
        yield* Effect.raceFirst(Effect.sleep(options.idleEvery), Queue.take(woken))
      })
      return yield* wait.pipe(Effect.andThen(Effect.sync(() => (pageVisible() ? Queue.offerUnsafe(queue, undefined) : false))), Effect.forever)
    }),
  )

/** Streams paced by whether the person is looking at this page. */
export class PageVisibility {
  static readonly tick = visibleTick
  static readonly activeTick = activeTick
  static readonly follow = whileVisible
}
