import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Duration, Effect, Stream } from 'effect'

/** The shortest time between two reads a thread's changes ask for. */
const refreshWindow = '2 seconds'

/**
 * When a reader of a busy source should read again: at the first change at once, then at most once per `window` while
 * changes keep coming. Changes that arrive inside a window ask for one read at its end, so the last one is never lost.
 * `late` is for a read whose data is written just after the change that announces it: it reads once more when the source
 * has been quiet for a little over a window. While the page is hidden its changes ask for nothing; the first read after
 * it is shown answers them all.
 */
export const readPerWindow =
  ({ window = refreshWindow, late = false }: { readonly window?: Duration.Input; readonly late?: boolean } = {}) =>
  <A, E, R>(changes: Stream.Stream<A, E, R>): Stream.Stream<void, E, R> => {
    const wait = (time: Duration.Input) => Stream.fromEffect(Effect.sleep(time))
    const reads = changes.pipe(
      Stream.as(undefined),
      // Holds the newest change that came while the window below is closed or the page is hidden.
      PageVisibility.whenShown,
      Stream.flatMap(() => Stream.concat(Stream.succeed(undefined), Stream.drain(wait(window)))),
    )

    // Longer than the window, so the next read of a busy source comes first and replaces this one.
    return late
      ? reads.pipe(Stream.switchMap(() => Stream.concat(Stream.succeed(undefined), wait(Duration.times(Duration.fromInputUnsafe(window), 1.25)))))
      : reads
  }
