import { Duration, Effect, Fiber, Latch, Semaphore } from 'effect'
import { separator } from './frames.ts'

/** Frames are joined up to this size: more gains nothing, and a relay closes the connection of a peer whose message is too large. */
const fullMessage = 64 * 1024

export interface Outbox {
  /** Sends the frame now, behind every frame that was waiting. */
  readonly send: (frame: string) => Effect.Effect<void>
  /** Sends the frame now when the connection was quiet, otherwise with the others of its window. */
  readonly join: (frame: string) => Effect.Effect<void>
}

/**
 * One connection's outgoing frames. Every message costs its own packet headers and its own wake-up on both ends, and
 * twenty running agents make forty small frames a second: frames that follow one another within `window` travel as one
 * message. The first frame after a quiet moment never waits, and an answer takes everything waiting along, so the order
 * of the frames is the order they were given in. A quiet connection runs no timer.
 */
export const makeOutbox = Effect.fn('transport outbox')(function* (options: {
  readonly write: (message: string) => Effect.Effect<void>
  /** Zero sends every frame as its own message. */
  readonly window: Duration.Duration
}) {
  const scope = yield* Effect.scope
  const one = yield* Semaphore.make(1)
  // Nothing is ever joined, so nothing waits: a frame a cancelled request loses is only its own.
  if (Duration.isZero(options.window)) {
    const send = (frame: string) => Semaphore.withPermit(one, options.write(frame))
    return { send, join: send } satisfies Outbox
  }

  const busy = yield* Latch.make(false)
  /** Messages in order; the last one still takes frames. */
  const waiting: Array<Array<string>> = []
  let size = 0
  let open = false
  const written = Semaphore.withPermit(
    one,
    Effect.suspend(() => {
      const messages = waiting.splice(0)
      size = 0
      return Effect.forEach(messages, message => options.write(message.join(separator)), { discard: true })
    }),
  )
  // The connection writes, not the request that asked: a cancelled request must not take the other streams' frames along.
  const flush = Effect.flatMap(Effect.forkIn(written, scope, { startImmediately: true }), Fiber.join)
  // A frame that would make the message too large starts the next one: a large answer travels alone, as large as it is.
  const add = (frame: string) => {
    const last = waiting.at(-1)
    if (last === undefined || size + frame.length >= fullMessage) {
      waiting.push([frame])
      size = frame.length
      return
    }
    last.push(frame)
    size += frame.length + separator.length
  }
  const send = (frame: string) =>
    Effect.suspend(() => {
      add(frame)
      return flush
    })
  yield* busy.await.pipe(
    Effect.andThen(Effect.sleep(options.window)),
    Effect.andThen(
      Effect.suspend(() => {
        if (waiting.length > 0) return flush
        open = false
        busy.closeUnsafe()
        return Effect.void
      }),
    ),
    Effect.forever,
    Effect.forkScoped,
  )
  const join = (frame: string) =>
    Effect.suspend(() => {
      add(frame)
      if (open) return size >= fullMessage || waiting.length > 1 ? flush : Effect.void
      // Both in one step: an interrupted request never leaves the window open with nothing to end it.
      open = true
      busy.openUnsafe()
      return flush
    })

  return { send, join } satisfies Outbox
})
