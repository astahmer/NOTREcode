import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

/**
 * Runs a load whose every try is cut off to its end: each try's rejection takes a macrotask, each pause the test clock.
 * Five pauses, and three more turns for what the caller does before its first try.
 */
export const spentTries = <A, E>(load: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const loading = yield* Effect.forkChild(load, { startImmediately: true })
    for (let tries = 0; tries < 8; tries++) {
      yield* Effect.promise(() => new Promise<void>(resolve => void setImmediate(resolve)))
      yield* TestClock.adjust('4 seconds')
    }
    return yield* Fiber.join(loading)
  })
