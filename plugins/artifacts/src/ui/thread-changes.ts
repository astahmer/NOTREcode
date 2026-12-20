import { KernelClient } from '@notrecode/web-plugin/client'
import { threadsWatch } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'

/** A burst of messages (an agent's steps) asks for one re-read, sent this long after its first change. */
const settleWithin = '3 seconds'

/** Read handles live between half and all of their TTL (5 min by default): a re-read this often keeps each tile's `src` alive. */
const resignEvery = '60 seconds'

/**
 * When a panel scoped to `thread` (`''`: every thread) should re-read: a message landed in it (`threads.watch` upserts
 * the thread on every message), or its read handles are about to expire. Replaces a 15 s poll that re-read the index of
 * every open panel's threads whether anything changed or not.
 */
export const threadChanges = (thread: string): Stream.Stream<void, never, KernelClient> =>
  Stream.merge(
    Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(threadsWatch, { limit: 0 })))).pipe(
      Stream.filter(event => event._tag === 'Upserted' && (thread === '' || event.thread.id === thread)),
      Stream.groupedWithin(Number.MAX_SAFE_INTEGER, settleWithin),
      Stream.catch(() => Stream.empty),
    ),
    Stream.tick(resignEvery).pipe(Stream.drop(1)),
  ).pipe(Stream.as(undefined))
