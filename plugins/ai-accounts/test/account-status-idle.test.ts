// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { refreshTicks } from '../src/ui/status.ts'

/** A hidden tab asks nothing: the bar's minute refresh waits for the person to look again (`pageShown` reads at once then). */
describe('account status refresh ticks', () => {
  it.effect('a hidden page sends no refresh for ten minutes; a visible one refreshes each minute', () =>
    Effect.gen(function* () {
      let state: 'hidden' | 'visible' = 'hidden'
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const ticks = yield* Ref.make(0)
          const running = yield* refreshTicks.pipe(
            Stream.runForEach(() => Ref.update(ticks, count => count + 1)),
            Effect.forkChild,
          )
          yield* TestClock.adjust('10 minutes')
          assert.strictEqual(yield* Ref.get(ticks), 0, 'no refresh while hidden')
          state = 'visible'
          yield* TestClock.adjust('3 minutes')
          assert.strictEqual(yield* Ref.get(ticks), 3, 'one refresh per visible minute')
          yield* Fiber.interrupt(running)
        }),
        Effect.sync(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        }),
      )
    }),
  )
})
