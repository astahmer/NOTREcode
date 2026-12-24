import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { chunkTries, triesNow } from '../src/chunk-tries.ts'

const cutOff = () => new TypeError('Failed to fetch dynamically imported module')

/** A chunk that never loads, counting how often it is asked for. */
const never = (cause: () => Error) => {
  let asked = 0
  return {
    asked: () => asked,
    load: (): Promise<string> => {
      asked += 1
      return Promise.reject(cause())
    },
  }
}

/** Lets the rejected promise of the running try reach its fiber: a macrotask, which the test clock does not hold. */
const settled = Effect.promise(() => new Promise<void>(resolve => void setImmediate(resolve)))

describe('chunkTries', () => {
  it.effect('tries a chunk that is cut off six times with a growing pause, then stops', () =>
    Effect.gen(function* () {
      const chunk = never(cutOff)
      const loading = yield* Effect.forkChild(Effect.exit(chunkTries(chunk.load)), { startImmediately: true })
      yield* settled
      const counts = [chunk.asked()]
      for (const millis of [250, 500, 1_000, 2_000, 4_000]) {
        yield* TestClock.adjust(millis - 1)
        yield* settled
        counts.push(chunk.asked())
        yield* TestClock.adjust(1)
        yield* settled
        counts.push(chunk.asked())
      }
      assert.deepStrictEqual(counts, [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6])
      assert.isTrue(Exit.isFailure(yield* Fiber.join(loading)))
      yield* TestClock.adjust('1 hour')
      yield* settled
      assert.strictEqual(chunk.asked(), 6)
    }),
  )

  it.effect('asks at once when the connection is back, without waiting for the pause to end', () =>
    Effect.gen(function* () {
      let away = true
      const loading = yield* Effect.forkChild(
        chunkTries(() => (away ? Promise.reject(cutOff()) : Promise.resolve('loaded'))),
        { startImmediately: true },
      )
      yield* settled
      away = false
      triesNow()
      assert.strictEqual(yield* Fiber.join(loading), 'loaded')
    }),
  )

  it.effect('does not ask again for code that arrived and is wrong', () =>
    Effect.gen(function* () {
      const chunk = never(() => new Error('the plugin did not load', { cause: new TypeError('api.defineView is not a function') }))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(chunkTries(chunk.load))))
      assert.strictEqual(chunk.asked(), 1)
    }),
  )
})
