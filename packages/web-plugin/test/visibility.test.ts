// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Queue, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { PageVisibility } from '../src/visibility.ts'

/**
 * A hidden tab does not start new server polls: every visibility-gated poll waits until the person looks at the tab
 * again, then resumes.
 */
/** Lets the forked follower run: the page's events are not timers, so no clock needs to move. */
const settled = Effect.repeat(Effect.yieldNow, { times: 9 })

describe('page visibility', () => {
  it.effect('PageVisibility.follow follows its source only while the tab is shown, and follows it anew when the tab is back', () =>
    Effect.gen(function* () {
      let state: 'hidden' | 'visible' = 'visible'
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      const flip = (next: 'hidden' | 'visible') =>
        Effect.sync(() => {
          state = next
          document.dispatchEvent(new Event('visibilitychange'))
        })
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const opened = yield* Ref.make(0)
          const open = yield* Ref.make(0)
          // A server stream as the page sees it: one subscription per follow, open until it is ended.
          const source = Stream.fromEffect(Ref.update(opened, count => count + 1).pipe(Effect.andThen(Ref.update(open, count => count + 1)))).pipe(
            Stream.concat(Stream.never),
            Stream.ensuring(Ref.update(open, count => count - 1)),
          )
          const running = yield* PageVisibility.follow(source).pipe(Stream.runDrain, Effect.forkChild)
          yield* settled
          assert.deepStrictEqual([yield* Ref.get(opened), yield* Ref.get(open)], [1, 1], 'a shown tab follows at once')
          yield* flip('hidden')
          yield* settled
          assert.strictEqual(yield* Ref.get(open), 0, 'a hidden tab ends its subscription')
          yield* flip('hidden')
          yield* flip('visible')
          yield* settled
          assert.deepStrictEqual([yield* Ref.get(opened), yield* Ref.get(open)], [2, 1], 'shown again, it follows once more')
          yield* Fiber.interrupt(running)
        }),
        Effect.sync(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        }),
      )
    }),
  )

  it.effect('PageVisibility.whenShown holds the changes of a hidden tab and gives the newest one, once, when it is back', () =>
    Effect.gen(function* () {
      let state: 'hidden' | 'visible' = 'visible'
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      const flip = (next: 'hidden' | 'visible') =>
        Effect.sync(() => {
          state = next
          document.dispatchEvent(new Event('visibilitychange'))
        })
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const changes = yield* Queue.unbounded<number>()
          const got: Array<number> = []
          const running = yield* Stream.fromQueue(changes).pipe(
            PageVisibility.whenShown,
            Stream.runForEach(change => Effect.sync(() => got.push(change))),
            Effect.forkChild,
          )
          const change = (value: number) => Queue.offer(changes, value).pipe(Effect.andThen(settled))
          yield* change(1)
          assert.deepStrictEqual(got, [1], 'a shown tab gets a change at once')
          yield* flip('hidden')
          for (const value of [2, 3, 4]) yield* change(value)
          assert.deepStrictEqual(got, [1], 'a hidden tab gets none')
          yield* flip('visible')
          yield* settled
          assert.deepStrictEqual(got, [1, 4], 'back, it gets the newest one, without a wait')
          yield* change(5)
          assert.deepStrictEqual(got, [1, 4, 5])
          yield* flip('hidden')
          yield* flip('visible')
          yield* settled
          assert.deepStrictEqual(got, [1, 4, 5], 'nothing changed while it was hidden: nothing to do')
          yield* Fiber.interrupt(running)
        }),
        Effect.sync(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        }),
      )
    }),
  )

  it.effect('PageVisibility.activeTick slows once the page goes untouched and is fast again at the next input', () =>
    Effect.gen(function* () {
      const ticks = yield* Ref.make(0)
      const running = yield* PageVisibility.activeTick({ every: '2 seconds', idleEvery: '10 seconds', idleAfter: '30 seconds' }).pipe(
        Stream.runForEach(() => Ref.update(ticks, count => count + 1)),
        Effect.forkChild,
      )
      const advance = (seconds: number) => Effect.forEach(Array.from({ length: seconds }), () => TestClock.adjust('1 second'), { discard: true })
      yield* advance(30)
      assert.strictEqual(yield* Ref.get(ticks), 15, 'every 2 s while just used')
      yield* advance(60)
      assert.strictEqual(yield* Ref.get(ticks), 21, 'every 10 s once untouched')
      yield* advance(3)
      window.dispatchEvent(new Event('keydown'))
      yield* advance(1)
      yield* Effect.yieldNow
      assert.strictEqual(yield* Ref.get(ticks), 22, 'an input ends the slow wait at once')
      yield* advance(4)
      assert.strictEqual(yield* Ref.get(ticks), 24, 'and the pace is 2 s again')
      yield* Fiber.interrupt(running)
    }),
  )
})
