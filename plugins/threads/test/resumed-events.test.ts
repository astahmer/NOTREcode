import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Queue, Stream } from 'effect'
import { ResumedEvents } from '@notrecode/threads/web/resumed-events'

/** A tab back on screen reads on from the last event it drew: what it missed, then the live feed it shares. */

const event = (cursor: number) => ({ cursor })
const cursors = (events: Iterable<{ readonly cursor: number }>) => [...events].map(each => each.cursor)

describe('a live feed read on from a cursor', () => {
  // Planted fault: drop the `seen` filter and 5 comes twice; read `live` before `missed` and 3 and 4 come after 5.
  it.effect('what was missed comes first, then live, each event once and in order', () =>
    Effect.gen(function* () {
      const live = yield* Queue.unbounded<{ readonly cursor: number }>()
      const missed = yield* Queue.unbounded<{ readonly cursor: number }>()
      const read = yield* Effect.forkScoped(
        ResumedEvents.of({ after: 2, live: Stream.fromQueue(live), missed: Stream.fromQueue(missed) }).pipe(Stream.take(4), Stream.runCollect),
      )
      yield* Queue.offerAll(missed, [event(3), event(4), event(5)])
      yield* Queue.offerAll(live, [event(5), event(6)])
      // Both feeds carry what comes next: whichever answers first, 6 is the event that ends the catch-up at the latest.
      yield* Queue.offer(missed, event(6))
      assert.deepStrictEqual(cursors(yield* Fiber.join(read)), [3, 4, 5, 6])
    }),
  )

  // Planted fault: without `takeUntil` the private catch-up stays open beside the shared feed and `left` never settles.
  it.effect('the catch-up is left once it reaches the live feed', () =>
    Effect.gen(function* () {
      const left = yield* Deferred.make<void>()
      const liveSent = yield* Deferred.make<void>()
      const live = Stream.concat(
        Stream.make(event(4)),
        Stream.unwrap(Effect.as(Deferred.succeed(liveSent, undefined), Stream.concat(Stream.make(event(5)), Stream.never))),
      )
      const missed = Stream.concat(Stream.unwrap(Effect.as(Deferred.await(liveSent), Stream.make(event(3), event(4)))), Stream.never).pipe(
        Stream.ensuring(Deferred.succeed(left, undefined)),
      )
      const read = yield* Effect.forkScoped(ResumedEvents.of({ after: 2, live, missed }).pipe(Stream.take(3), Stream.runCollect))
      yield* Deferred.await(left)
      assert.deepStrictEqual(cursors(yield* Fiber.join(read)), [3, 4, 5])
    }),
  )

  // Planted fault: filter the notice by its cursor and the view drops the notice and every event of the new log.
  it.effect('a log that began again is said, and its events follow from their new numbers', () =>
    Effect.gen(function* () {
      const restarted = { cursor: 0, restarted: true } as const
      const missed = yield* ResumedEvents.of({
        after: 900,
        live: Stream.make(event(3), event(4)),
        missed: Stream.make(restarted, event(1), event(2), event(3)),
      }).pipe(Stream.runCollect)
      assert.deepStrictEqual(cursors(missed).slice(-2), [3, 4])
      assert.strictEqual([...missed].filter(each => 'restarted' in each).length, 1)
      const live = yield* ResumedEvents.of({ after: 900, live: Stream.make(event(901), restarted, event(1)), missed: Stream.empty }).pipe(Stream.runCollect)
      assert.deepStrictEqual(cursors(live), [901, 0, 1])
    }),
  )

  // Planted fault: without the `Stream.catch` the failed catch-up ends the view's live feed.
  it.effect('a catch-up that fails goes on live', () =>
    Effect.gen(function* () {
      const events = yield* ResumedEvents.of({ after: 2, live: Stream.make(event(7), event(8)), missed: Stream.fail('refused') }).pipe(Stream.runCollect)
      assert.deepStrictEqual(cursors(events), [7, 8])
    }),
  )
})
