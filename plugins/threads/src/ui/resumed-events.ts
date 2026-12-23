import { type Cause, Effect, Queue, Stream } from 'effect'

/** One element of a feed that numbers what it sends; `restarted` says the numbers began again after `cursor`. */
interface Numbered {
  readonly cursor: number
  readonly restarted?: true
}

/**
 * A live feed read on from the last event its reader saw: what it missed first, then live, each event once and in order.
 * The two are separate requests because a live feed is shared by everyone who follows it (`StreamOptions.follow`) and one
 * that starts at a cursor is this reader's alone: `missed` is left as soon as it reaches the live feed's first event.
 */
const of = <A extends Numbered, E, R, E2, R2>(options: {
  readonly after: number
  readonly live: Stream.Stream<A, E, R>
  readonly missed: Stream.Stream<A, E2, R2>
}): Stream.Stream<A, E, R | R2> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // audit-justified unbounded-queue: holds the live events of one catch-up, which ends at the first event both feeds sent
      const held = yield* Queue.unbounded<A, E | Cause.Done>()
      let firstLive: number | undefined
      let seen = options.after
      yield* options.live.pipe(
        Stream.runForEach(event =>
          Effect.suspend(() => {
            firstLive ??= event.cursor
            return Queue.offer(held, event)
          }),
        ),
        Effect.onExit(exit => Effect.sync(() => (exit._tag === 'Success' ? Queue.endUnsafe(held) : Queue.failCauseUnsafe(held, exit.cause)))),
        Effect.forkScoped,
      )
      // A catch-up that fails costs only what was missed: the finished steps are in the thread, and live goes on.
      const caughtUp = options.missed.pipe(
        Stream.takeUntil(event => firstLive !== undefined && event.cursor >= firstLive),
        Stream.catch(() => Stream.empty),
      )

      return Stream.concat(caughtUp, Stream.fromQueue(held)).pipe(
        Stream.filter(event => {
          if (event.restarted !== true && event.cursor <= seen) return false
          seen = event.cursor
          return true
        }),
      )
    }),
  )

export class ResumedEvents {
  static readonly of = of
}
