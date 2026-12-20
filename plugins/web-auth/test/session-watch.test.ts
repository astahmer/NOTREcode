import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, Effect, Fiber, Queue, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { ConnectionStatus } from '@notrecode/transport/client'
import { connectionWakes, SessionCheck, type SessionProblem, type SessionWatchTab, watchSession } from '../src/web/session-watch.ts'

/** A page whose tab is visible and never leaves: the watch's own cadence is what the test counts. */
const visible: SessionWatchTab = { isHidden: () => false, whenVisible: Effect.never }

/**
 * A check that answers the given problems in order (the last one repeats) and records when it ran, on the test clock:
 * nothing sleeps here, so the recorded instants are exactly the watch's own cadence.
 */
const recorder = (answers: ReadonlyArray<SessionProblem>) =>
  Effect.gen(function* () {
    const times = yield* Ref.make<ReadonlyArray<number>>([])
    const answer = yield* Ref.make(0)

    const check = Effect.gen(function* () {
      const index = yield* Ref.getAndUpdate(answer, current => current + 1)
      const now = yield* Clock.currentTimeMillis
      yield* Ref.update(times, seen => [...seen, now])

      return answers[Math.min(index, answers.length - 1)] ?? 'served'
    })
    return { times, check }
  })

describe('the served page session watch', () => {
  it.effect('a served page checks once every 5 minutes: the server pushes a revoke, the check is only the fallback', () =>
    Effect.gen(function* () {
      const page = yield* recorder(['served'])
      const fiber = yield* watchSession({ tab: visible, check: page.check, onExpired: Effect.void }).pipe(Effect.forkChild)
      yield* TestClock.adjust('11 minutes')
      assert.deepStrictEqual(yield* Ref.get(page.times), [300_000, 600_000], 'one check per 5 minutes')
      yield* Fiber.interrupt(fiber)
    }),
  )

  it.effect('a check that keeps failing retries from 5 s up to one a minute, and a served answer restores the fallback', () =>
    Effect.gen(function* () {
      const failures = yield* recorder(['unreachable'])
      const failing = yield* watchSession({ tab: visible, check: failures.check, onExpired: Effect.void }).pipe(Effect.forkChild)
      yield* TestClock.adjust('500 seconds')
      assert.deepStrictEqual(
        yield* Ref.get(failures.times),
        [300_000, 305_000, 315_000, 335_000, 375_000, 435_000, 495_000],
        'the wait doubles from 5 s up to the 60 s cap',
      )
      yield* Fiber.interrupt(failing)
      const recovered = yield* recorder(['unreachable', 'served', 'served'])
      const second = yield* watchSession({ tab: visible, check: recovered.check, onExpired: Effect.void }).pipe(Effect.forkChild)
      yield* TestClock.adjust('611 seconds')
      const secondTimes = (yield* Ref.get(recovered.times)).map(time => time - 500_000)
      assert.deepStrictEqual(secondTimes, [300_000, 305_000, 605_000], 'a served answer goes back to the 5-minute fallback')
      yield* Fiber.interrupt(second)
    }),
  )

  it.effect('a connection wake (a reconnect, or the socket closing) checks at once instead of waiting for the fallback', () =>
    Effect.gen(function* () {
      const wakes = yield* Queue.unbounded<void>()
      const page = yield* recorder(['served', 'expired'])
      const endings = yield* Ref.make(0)
      const fiber = yield* watchSession({
        tab: visible,
        check: page.check,
        onExpired: Ref.update(endings, count => count + 1),
        wakes: Stream.fromQueue(wakes),
      }).pipe(Effect.forkChild)
      yield* TestClock.adjust('10 seconds')
      yield* Queue.offer(wakes, undefined)
      yield* TestClock.adjust('1 millis')
      assert.deepStrictEqual(yield* Ref.get(page.times), [10_000], 'checked the moment the connection changed')
      yield* TestClock.adjust('5 seconds')
      yield* Queue.offer(wakes, undefined)
      yield* Fiber.join(fiber)
      assert.strictEqual(yield* Ref.get(endings), 1, 'the second wake found the session revoked and ended the page')
    }),
  )

  it.effect('the connection wakes the watch when it comes back or closes for good, never on the status it starts in', () =>
    Effect.gen(function* () {
      const statuses: ReadonlyArray<ConnectionStatus> = ['connected', 'reconnecting', 'connected', 'reconnecting', 'reconnecting', 'closed']
      const wakes = yield* Stream.runCollect(connectionWakes(Stream.fromIterable(statuses)))
      assert.deepStrictEqual(Array.from(wakes), ['connected', 'closed'])
    }),
  )

  it.effect('the first connect is not a wake, even when the watch subscribes before the socket opens', () =>
    Effect.gen(function* () {
      const statuses: ReadonlyArray<ConnectionStatus> = ['reconnecting', 'connected', 'reconnecting', 'connected']
      const wakes = yield* Stream.runCollect(connectionWakes(Stream.fromIterable(statuses)))
      assert.deepStrictEqual(Array.from(wakes), ['connected'])
    }),
  )

  it.effect('a hidden tab asks nothing, and asks once more as soon as it is visible', () =>
    Effect.gen(function* () {
      let hidden = true
      const gate = yield* Deferred.make<void>()
      const tab: SessionWatchTab = { isHidden: () => hidden, whenVisible: Deferred.await(gate) }
      const page = yield* recorder(['served'])
      const fiber = yield* watchSession({ tab, check: page.check, onExpired: Effect.void }).pipe(Effect.forkChild)
      yield* TestClock.adjust('20 minutes')
      assert.deepStrictEqual(yield* Ref.get(page.times), [], 'no check while the tab is hidden')
      hidden = false
      yield* Deferred.succeed(gate, undefined)
      yield* TestClock.adjust('1 millis')
      assert.strictEqual((yield* Ref.get(page.times)).length, 1, 'one check the moment the tab is back')
      yield* Fiber.interrupt(fiber)
    }),
  )

  it.effect('an expired session ends the page once, and nothing checks after it', () =>
    Effect.gen(function* () {
      const page = yield* recorder(['expired'])
      const endings = yield* Ref.make(0)
      const fiber = yield* watchSession({ tab: visible, check: page.check, onExpired: Ref.update(endings, count => count + 1) }).pipe(Effect.forkChild)
      yield* TestClock.adjust('6 minutes')
      yield* Fiber.join(fiber)
      assert.strictEqual(yield* Ref.get(endings), 1, 'the page ended exactly once')
      assert.strictEqual((yield* Ref.get(page.times)).length, 1, 'the watch stopped with it')
    }),
  )

  it.effect('the next wait doubles from the first retry and stops at the cap; a served answer waits the fallback', () => {
    assert.strictEqual(SessionCheck.next(SessionCheck.fallbackMillis, 'unreachable'), SessionCheck.firstMillis)
    assert.strictEqual(SessionCheck.next(0, 'unreachable'), SessionCheck.firstMillis)
    assert.strictEqual(SessionCheck.next(SessionCheck.firstMillis, 'unreachable'), 10_000)
    assert.strictEqual(SessionCheck.next(40_000, 'broken'), SessionCheck.maxMillis)
    assert.strictEqual(SessionCheck.next(SessionCheck.maxMillis, 'unreachable'), SessionCheck.maxMillis)
    assert.strictEqual(SessionCheck.next(SessionCheck.maxMillis, 'served'), SessionCheck.fallbackMillis)
    return Effect.void
  })
})
