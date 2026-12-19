import type { Schema } from 'effect'
import { Duration, Effect, Stream } from 'effect'
import { encodedOperation } from '@notrecode/transport/client'
import { KernelClient } from './client.ts'

/**
 * A declared query's answers as they change (`PanelKind.badge`, `StatusItem.query`): read once connected, then again on
 * every event of its `watch` subscription, and nothing else: a watched query has no timer. A query that names no watch
 * is read again every 5 min while the page is visible, a safety net rather than a refresh: an idle page re-reading every
 * status item every 30 s was most of its WebSocket traffic, so a value that should move sooner declares its plugin's
 * watch. A failed read (the plugin turned off, the query refused) answers `null`, so a stale value never stays; a watch
 * that ends or fails falls back to the 5 min read.
 */

/** How long a burst of events (a watch's first snapshot, one row per item) settles before the query is read again. */
const settle = Duration.millis(150)
const pollEvery = Duration.minutes(5)

const visible = () => globalThis.document?.visibilityState !== 'hidden'

export const queryAnswers = (query: {
  readonly operation: string
  readonly input?: Readonly<Record<string, Schema.Json>> | undefined
  readonly watch?: string | undefined
  readonly watchInput?: Readonly<Record<string, Schema.Json>> | undefined
}): Stream.Stream<Schema.Json | null, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client => {
      // A declared query is a read: marking it read-only lets the transport share one in-flight request between every
      // badge and status item asking the same operation and input, and stops each read from clearing the page's cache.
      const read = client.invokeById(query.operation, query.input ?? {}, { readOnly: true }).pipe(Effect.orElseSucceed(() => null))
      const poll = Stream.tick(pollEvery).pipe(Stream.filter(visible))
      const triggers =
        query.watch === undefined
          ? poll
          : Stream.concat(
              Stream.make(undefined),
              client.stream(encodedOperation(query.watch, 'subscription'), query.watchInput ?? {}).pipe(
                Stream.debounce(settle),
                Stream.catch(() => poll),
              ),
            )
      return Effect.succeed(triggers.pipe(Stream.mapEffect(() => read)))
    }),
  )
