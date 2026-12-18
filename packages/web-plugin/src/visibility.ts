import { Duration, Effect, Queue, Stream } from 'effect'

/**
 * Whether this page is in a tab the person is looking at (true outside a browser): a hidden tab keeps its streams open
 * but starts no new polls, so several open tabs do not multiply the server reads of the same status items and panels.
 */
const pageVisible = (): boolean => globalThis.document?.visibilityState !== 'hidden'

/** Waits while the page is hidden, checking once a second, and resolves at once when visible. */
export const waitUntilVisible: Effect.Effect<void> = Effect.suspend(() =>
  pageVisible() ? Effect.void : Effect.sleep(Duration.seconds(1)).pipe(Effect.andThen(waitUntilVisible)),
)

/** A `Stream.tick` that emits only while the page is visible: the first tick is immediate, as `Stream.tick`'s is. */
export const visibleTick = (every: Duration.Input): Stream.Stream<void> => Stream.tick(every).pipe(Stream.filter(pageVisible))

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
