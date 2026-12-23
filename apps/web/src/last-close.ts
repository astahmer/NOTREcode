import { Effect, Fiber, Option } from 'effect'

/** How long the last session may take to close once nobody is left to end its process from outside. */
export const lastCloseLimit = '10 seconds'

/**
 * Closes the last session of a process whose test worker may be gone, and runs `end` when the close does not finish: a
 * close that never ended kept such a process alive for good. The kernel limits a plugin's release only.
 */
export const closeLast = Effect.fn('dev session last close')(function* (options: { readonly close: Effect.Effect<void>; readonly end: Effect.Effect<void> }) {
  const closing = yield* Effect.forkDetach(options.close)
  const closed = yield* Effect.interruptible(Fiber.await(closing)).pipe(Effect.timeoutOption(lastCloseLimit))
  if (Option.isNone(closed)) yield* options.end
})
