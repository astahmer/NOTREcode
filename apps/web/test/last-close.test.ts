import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { closeLast, lastCloseLimit } from '../src/last-close.ts'

/** The caller is a finalizer, which cannot be interrupted: the limit must hold there too. */
const started = (close: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const ended = yield* Deferred.make<void>()
    const closing = yield* Effect.forkChild(Effect.uninterruptible(closeLast({ close, end: Effect.asVoid(Deferred.succeed(ended, undefined)) })))

    return { ended: Deferred.isDone(ended), closing }
  })

describe('the last close of a warm server', () => {
  it.effect('ends the process when the close never finishes, and not before the limit', () =>
    Effect.gen(function* () {
      const { ended, closing } = yield* started(Effect.never)
      yield* TestClock.adjust('9 seconds')
      assert.isFalse(yield* ended, 'a slow close still has time')
      yield* TestClock.adjust(lastCloseLimit)
      yield* Fiber.join(closing)
      assert.isTrue(yield* ended)
    }),
  )

  it.effect('leaves the process alone when the close finishes in time', () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>()
      const { ended, closing } = yield* started(Deferred.await(closed))
      yield* TestClock.adjust('9 seconds')
      yield* Deferred.succeed(closed, undefined)
      yield* Fiber.join(closing)
      yield* TestClock.adjust(lastCloseLimit)
      assert.isFalse(yield* ended)
    }),
  )
})
