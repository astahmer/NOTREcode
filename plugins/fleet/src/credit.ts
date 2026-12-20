import { Effect, Latch } from 'effect'

/**
 * Credit flow control for the fleet's metered frames: a streamed program's `Output` and a port tunnel's `TunnelData`.
 * The reader grants a window up front; the writer spends one credit per frame and waits at zero; the reader returns
 * credit in `Credit` frames as it consumes. Either end therefore holds at most a window of the other's unread frames.
 */

/** Frames a writer may still send: `take` spends one and waits at zero, `grant` adds more, `release` stops metering. */
export interface CreditGate {
  readonly grant: (n: number) => void
  readonly take: Effect.Effect<void>
  /**
   * Lets every waiting and future `take` through: what a closed stream or tunnel does, so a writer paused on credit
   * nobody will grant again finds the close instead of waiting forever.
   */
  readonly release: () => void
}

export const makeCreditGate = (initial: number): CreditGate => {
  let available = initial
  let released = false
  const positive = Latch.makeUnsafe(initial > 0)
  const take: Effect.Effect<void> = Effect.suspend(() => {
    if (released) return Effect.void
    if (available === 0) return Effect.andThen(positive.await, take)
    available -= 1
    if (available === 0) positive.closeUnsafe()
    return Effect.void
  })
  return {
    grant: n => {
      available += n
      if (available > 0) positive.openUnsafe()
    },
    take,
    release: () => {
      released = true
      positive.openUnsafe()
    },
  }
}

/**
 * The reader's side: `consumed` counts one frame taken and returns credit in batches of half the window, as
 * `packages/transport` does, so a fast reader sends one `Credit` per half window instead of one per frame.
 */
export const makeCreditReturn = <E, R>(window: number, send: (n: number) => Effect.Effect<void, E, R>) => {
  let consumed = 0
  const every = Math.max(1, Math.floor(window / 2))
  return {
    consumed: Effect.suspend((): Effect.Effect<void, E, R> => {
      consumed += 1
      if (consumed < every) return Effect.void
      const grant = send(consumed)
      consumed = 0
      return grant
    }),
  }
}
