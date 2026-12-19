// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { activeTick, waitUntilVisible } from '../src/visibility.ts'

/**
 * A hidden tab does not start new server polls: every visibility-gated poll waits until the person looks at the tab
 * again, then resumes.
 */
describe('page visibility', () => {
  it.effect('waitUntilVisible waits while the page is hidden and resumes once it is visible', () =>
    Effect.gen(function* () {
      let state: 'hidden' | 'visible' = 'hidden'
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const done = yield* Ref.make(false)
          const waiting = yield* waitUntilVisible.pipe(Effect.andThen(Ref.set(done, true)), Effect.forkChild)
          yield* TestClock.adjust('1 second')
          assert.isFalse(yield* Ref.get(done), 'the wait is still open while the tab is hidden')
          state = 'visible'
          yield* TestClock.adjust('1 second')
          yield* Fiber.join(waiting)
          assert.isTrue(yield* Ref.get(done), 'the wait finished once the tab was visible')
        }),
        Effect.sync(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        }),
      )
    }),
  )

  it.effect('activeTick slows once the page goes untouched and is fast again at the next input', () =>
    Effect.gen(function* () {
      const ticks = yield* Ref.make(0)
      const running = yield* activeTick({ every: '2 seconds', idleEvery: '10 seconds', idleAfter: '30 seconds' }).pipe(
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
