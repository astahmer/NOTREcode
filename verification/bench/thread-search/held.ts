import { Effect } from 'effect'

/** The longest gap between two turns of a fiber that only yields, while `work` runs. */
export const held = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let longest = 0
    let last = performance.now()
    const turn = Effect.sync(() => {
      const now = performance.now()
      longest = Math.max(longest, now - last)
      last = now
    })
    yield* Effect.forkChild(Effect.forever(Effect.andThen(turn, Effect.yieldNow)))
    yield* Effect.yieldNow
    const started = performance.now()
    const answer = yield* work
    const ms = performance.now() - started
    yield* Effect.yieldNow
    yield* turn

    return { answer, ms, longest }
  }).pipe(Effect.scoped)
