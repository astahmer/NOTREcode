import { IslandParams } from '@notrecode/web-plugin'
import { Effect, Option, Queue, Stream } from 'effect'

/**
 * The page's own word that who a thread reaches changed here (Keep private), so its header and row chips read it again
 * at once. In-page only: nothing runs until a chip is drawn, and a chip stops listening when it goes. Another person's
 * page learns it on its next read.
 */

const listeners = new Set<(thread: string) => void>()

export const audienceChanged = (thread: string) =>
  Effect.sync(() => {
    for (const listener of listeners) listener(thread)
  })

/** One signal each time the page changes the audience of the drawn island's thread (`IslandParams.threadId`). */
export const ownThreadChanges: Stream.Stream<void> = Stream.unwrap(
  Effect.map(Effect.serviceOption(IslandParams), params => {
    const thread = Option.match(params, { onNone: () => '', onSome: value => value.threadId ?? '' })
    return Stream.callback<string>(queue =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (changed: string) => Queue.offerUnsafe(queue, changed)
          listeners.add(listener)
          return listener
        }),
        listener => Effect.sync(() => listeners.delete(listener)),
      ),
    ).pipe(
      Stream.filter(changed => thread !== '' && changed === thread),
      Stream.as(undefined),
    )
  }),
)
