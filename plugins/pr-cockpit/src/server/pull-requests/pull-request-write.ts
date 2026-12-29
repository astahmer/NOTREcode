import { Effect, Fiber } from 'effect'

export const runPullRequestWrite = Effect.fnUntraced(function* <A, E, R>(operation: Effect.Effect<A, E, R>): Effect.fn.Return<A, E, R> {
  const detached = yield* Effect.forkDetach(Effect.exit(operation))
  const exit = yield* Fiber.join(detached)
  return yield* exit
})
