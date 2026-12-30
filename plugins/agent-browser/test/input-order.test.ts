import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { makeLiveViews } from '../src/live.ts'

const threadId = 'thread'

/** A viewer who follows the thread's browser, and the input calls the browser got, in its order. */
const following = Effect.gen(function* () {
  const views = makeLiveViews()
  const there = yield* Deferred.make<void>()
  yield* views.view(threadId, { name: 'panel', codecs: [] }, Effect.void).pipe(
    Stream.runForEach(() => Deferred.succeed(there, undefined)),
    Effect.forkScoped,
  )
  yield* Deferred.await(there)
  const got: Array<number> = []
  const call = (number: number) =>
    views.inTurn(threadId, 'panel', number, passed =>
      Effect.andThen(
        Effect.sync(() => got.push(number)),
        passed,
      ),
    )

  return { views, got, call }
})

describe('the order of input calls', () => {
  it.effect('hands them on by their number, whatever order they came in', () =>
    Effect.gen(function* () {
      const { got, call } = yield* following
      yield* call(1)
      const late = yield* Effect.forEach([4, 3, 5], number => Effect.forkScoped(call(number), { startImmediately: true }))
      assert.deepStrictEqual(got, [1])
      yield* call(2)
      yield* Effect.forEach(late, Fiber.join)
      assert.deepStrictEqual(got, [1, 2, 3, 4, 5])
    }).pipe(Effect.scoped),
  )

  it.effect('does not wait for the answer to the one before', () =>
    Effect.gen(function* () {
      const { views, got, call } = yield* following
      const slow = yield* Effect.forkScoped(
        views.inTurn(threadId, 'panel', 1, passed => Effect.andThen(passed, Effect.never)),
        { startImmediately: true },
      )
      yield* call(2)
      assert.deepStrictEqual(got, [2])
      yield* Fiber.interrupt(slow)
    }).pipe(Effect.scoped),
  )

  it.effect('passes over one that never comes', () =>
    Effect.gen(function* () {
      const { got, call } = yield* following
      yield* call(1)
      const after = yield* Effect.forkScoped(call(3), { startImmediately: true })
      yield* TestClock.adjust('999 millis')
      assert.deepStrictEqual(got, [1])
      yield* TestClock.adjust('1 millis')
      yield* Fiber.join(after)
      assert.deepStrictEqual(got, [1, 3])
      // A connection that was lost starts a new viewer, which counts from where the panel is.
      yield* call(4)
      assert.deepStrictEqual(got, [1, 3, 4])
    }).pipe(Effect.scoped),
  )
})
