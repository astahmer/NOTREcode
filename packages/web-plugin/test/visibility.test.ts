// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, Fiber, Ref, Stream } from 'effect'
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

  // Planted fault: leave the slow feed open after an input and the panel stays 10 s behind someone who is back at it.
  it.effect('PageVisibility.followInUse opens a slower feed once the page goes untouched, and the fast one at the next input', () =>
    Effect.gen(function* () {
      const paces = yield* Ref.make<ReadonlyArray<number>>([])
      const running = yield* PageVisibility.followInUse({ every: '2 seconds', idleEvery: '10 seconds', idleAfter: '30 seconds' }, every =>
        Stream.concat(Stream.fromEffectDrain(Ref.update(paces, all => [...all, Duration.toMillis(every)])), Stream.never),
      ).pipe(Stream.runDrain, Effect.forkChild)
      const advance = (seconds: number) =>
        Effect.forEach(Array.from({ length: seconds }), () => TestClock.adjust('1 second'), { discard: true }).pipe(Effect.andThen(settled))
      const press = Effect.sync(() => window.dispatchEvent(new Event('keydown'))).pipe(Effect.andThen(settled))
      yield* advance(20)
      yield* press
      yield* advance(29)
      assert.deepStrictEqual(yield* Ref.get(paces), [2000], 'an input at 20 s keeps the fast feed past 30 s, without opening it again')
      yield* advance(2)
      assert.deepStrictEqual(yield* Ref.get(paces), [2000, 10_000], 'slower once untouched for 30 s')
      yield* press
      assert.deepStrictEqual(yield* Ref.get(paces), [2000, 10_000, 2000], 'an input brings the fast feed back at once')
      yield* Fiber.interrupt(running)
    }),
  )
})
