import { type Cause, Effect, Queue, Stream } from 'effect'

/**
 * The latest of what `sources` say, heard from this very step on: each source is followed before the caller goes on.
 * `Stream.toQueue` and `Stream.mergeAll` start their sources a turn later each, and on a busy page a turn takes tens of
 * milliseconds: a change written after the caller's read left and before that turn was heard by nobody. One value waits
 * at a time, the newest. The queue ends when every source has, and fails with the first that does.
 */
export const heardLatest = Effect.fnUntraced(function* <A, E, R>(sources: ReadonlyArray<Stream.Stream<A, E, R>>) {
  const queue = yield* Effect.acquireRelease(Queue.sliding<A, E | Cause.Done>(1), Queue.shutdown)
  yield* Effect.forEach(sources, source => Stream.runForEach(source, value => Queue.offer(queue, value)), { concurrency: 'unbounded', discard: true }).pipe(
    Queue.into(queue),
    Effect.forkScoped({ startImmediately: true }),
  )

  return queue
})

/** Several signals as one, each followed as soon as the merged stream is: `heardLatest`'s stream. */
export const heardTogether = <E, R>(sources: ReadonlyArray<Stream.Stream<void, E, R>>): Stream.Stream<void, E, R> =>
  Stream.unwrap(Effect.map(heardLatest(sources), Stream.fromQueue))
