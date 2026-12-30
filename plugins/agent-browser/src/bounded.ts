import { type Duration, Effect, Fiber } from 'effect'

/**
 * Waits for `wait`, at most this long, in a step that must run to its end: a clean-up. The bound holds although the step
 * itself cannot be interrupted, and a server that stops meanwhile does not cut the step short.
 */
export const bounded = <A, E, R>(wait: Effect.Effect<A, E, R>, bound: Duration.Input) =>
  Effect.uninterruptible(Effect.flatMap(Effect.forkDetach(Effect.timeoutOption(Effect.interruptible(wait), bound)), Fiber.join))
