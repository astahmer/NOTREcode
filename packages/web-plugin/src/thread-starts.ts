import type { StreamOptions } from '@notrecode/transport/client'
import { Deferred, Effect } from 'effect'

/**
 * Where a thread this page has just created begins on the event log (`agent.events`). Its first turn publishes before
 * any reader of the thread can be subscribed, so `agent.run` answers the offset it begins after, and the readers that
 * mount in between (the header's chips, the context column) wait for it: they then ask for the same events as the thread's
 * page, on one request, and none misses the first ones.
 */
const starts = new Map<string, Deferred.Deferred<number | undefined>>()

const followed = (after: number | undefined, late: boolean): StreamOptions => ({
  follow: { late, ...(after === undefined ? {} : { after: String(after) }) },
})

export const threadStarts = {
  /** The thread exists and its first turn is about to be asked for; `settle` always follows. */
  begin: (threadId: string): void => {
    starts.set(threadId, Deferred.makeUnsafe<number | undefined>())
  },
  /** The turn's offset; `undefined` when it has none (no turn started), and its readers read from now on. */
  settle: (threadId: string, after: number | undefined): Effect.Effect<void> =>
    Effect.suspend(() => {
      const start = starts.get(threadId)
      if (start === undefined) return Effect.void
      if (after === undefined) starts.delete(threadId)

      return Effect.asVoid(Deferred.succeed(start, after))
    }),
  /**
   * The thread's page reads from its offset now: a reader that mounts later joins it from that moment on. Answers whether
   * this read is the thread's first, which the readers that waited ask for too.
   */
  opened: (threadId: string): Effect.Effect<boolean> =>
    Effect.sync(() => {
      const start = starts.get(threadId)

      return start !== undefined && Deferred.isDoneUnsafe(start) && starts.delete(threadId)
    }),
  /** How a reader beside the thread's page follows its events (`client.stream(agentEvents, { threadId }, options)`). */
  reading: (threadId: string): Effect.Effect<StreamOptions> =>
    Effect.suspend(() => {
      const start = starts.get(threadId)
      if (start === undefined) return Effect.succeed(followed(undefined, true))
      const waits = !Deferred.isDoneUnsafe(start)

      return Effect.map(Deferred.await(start), after => followed(after, after === undefined || !waits))
    }),
}
