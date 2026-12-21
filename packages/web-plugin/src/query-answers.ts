import type { Schema } from 'effect'
import { Duration, Effect, Latch, Ref, Stream } from 'effect'
import { encodedOperation } from '@notrecode/transport/client'
import { KernelClient } from './client.ts'

/**
 * A declared query's answers as they change (`PanelKind.badge`, `StatusItem.query`): read once connected, then again on
 * every event of its `watch` subscription after that read answered (called with `watchInput`, default `{}`), and nothing else: a watched query has no timer. A query that names no watch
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
  readonly watchSnapshot?: boolean | undefined
}): Stream.Stream<Schema.Json | null, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client => {
      // A declared query is a read: marking it read-only lets the transport share one in-flight request between every
      // badge and status item asking the same operation and input, and stops each read from clearing the page's cache.
      const read = client.invokeById(query.operation, query.input ?? {}, { readOnly: true }).pipe(Effect.orElseSucceed(() => null))
      const poll = Stream.tick(pollEvery).pipe(Stream.filter(visible))
      if (query.watch === undefined) return Effect.succeed(poll.pipe(Stream.mapEffect(() => read)))
      const watch = query.watch
      return Effect.gen(function* () {
        // The watch opens before the mount read, so its subscribe snapshot (`watchSnapshot`, default true) is what that
        // read answers. Any other event before the answer may postdate what the read saw: it earns one read once the
        // answer is in.
        const snapshots = query.watchSnapshot === false ? 0 : 1
        const opened = yield* Latch.make(false)
        const mountRead = yield* Ref.make({ answered: false, early: 0 })
        const news = client.stream(encodedOperation(watch, 'subscription'), query.watchInput ?? {}).pipe(
          Stream.onStart(opened.open),
          Stream.filterEffect(() => Ref.modify(mountRead, state => (state.answered ? [true, state] : [false, { answered: false, early: state.early + 1 }]))),
          Stream.debounce(settle),
          Stream.catch(() => Stream.unwrap(opened.open.pipe(Effect.as(poll)))),
          Stream.mapEffect(() => read),
        )
        const mount = Stream.fromEffect(opened.await.pipe(Effect.andThen(read))).pipe(
          Stream.concat(
            Stream.unwrap(
              Ref.modify(mountRead, state => [state.early > snapshots, { answered: true, early: state.early }]).pipe(
                Effect.map(missed => (missed ? Stream.fromEffect(read) : Stream.empty)),
              ),
            ),
          ),
        )

        return Stream.merge(news, mount)
      })
    }),
  )
