import { Duration, Effect, Latch, Option, Ref, Schema, Stream } from 'effect'
import { settled } from '@notrecode/runtime-contracts/settled'
import { encodedOperation } from '@notrecode/transport/client'
import { Connection, KernelClient } from './client.ts'
import { PageVisibility } from './visibility.ts'

/**
 * A declared query's answers as they change (`PanelKind.badge`, `StatusItem.query`): read once connected, then again on
 * every event of its `watch` subscription after that read answered (only those `watchOnly` names), once the connection is
 * back after a drop, and once the server's plugins were replaced under a watch that sends no snapshot. Nothing else reads
 * it: a watched query has no timer, and while the page is hidden those
 * reads wait until it is shown. Every query following one watch asks for
 * it with the same input, so a page opens it once however many badges narrow it. A query that names no watch
 * is read again every 5 min while the page is visible, a safety net rather than a refresh: an idle page re-reading every
 * status item every 30 s was most of its WebSocket traffic, so a value that should move sooner declares its plugin's
 * watch. A failed read (the plugin turned off, the query refused) answers `null`, so a stale value never stays; a watch
 * that ends or fails falls back to the 5 min read.
 */

/** The query is read again once a burst of events (a watch's first snapshot, one row per item) is quiet, and at the latest 2 s after its first event. */
const settle = { quiet: '150 millis', atMost: '2 seconds' } as const
const pollEvery = Duration.minutes(5)

const eventFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** Whether an event is about what `only` names. One that leaves a named field out says nothing about it, so it counts. */
const concerns = (only: Readonly<Record<string, string>>, event: Schema.Json) =>
  Option.match(eventFields(event), {
    onNone: () => true,
    onSome: fields => Object.entries(only).every(([field, value]) => fields[field] === undefined || fields[field] === value),
  })

const visible = () => globalThis.document?.visibilityState !== 'hidden'

export const queryAnswers = (query: {
  readonly operation: string
  readonly input?: Readonly<Record<string, Schema.Json>> | undefined
  readonly watch?: string | undefined
  readonly watchOnly?: Readonly<Record<string, string>> | undefined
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
      const only = query.watchOnly ?? {}
      return Effect.gen(function* () {
        // The watch opens before the mount read, so its subscribe snapshot (`watchSnapshot`, default true) is what that
        // read answers. Any other event before the answer may postdate what the read saw: it earns one read once the
        // answer is in.
        const snapshots = query.watchSnapshot === false ? 0 : 1
        const opened = yield* Latch.make(false)
        const mountRead = yield* Ref.make({ answered: false, early: 0 })
        // A watch with no snapshot says only what changes from now, so a badge drawn later joins the stream already open.
        const events = client.stream(encodedOperation(watch, 'subscription'), {}, snapshots === 0 ? { follow: { late: true } } : undefined).pipe(
          Stream.onStart(opened.open),
          Stream.filter(event => concerns(only, event)),
          Stream.filterEffect(() => Ref.modify(mountRead, state => (state.answered ? [true, state] : [false, { answered: false, early: state.early + 1 }]))),
        )
        // Settled together: a watch that sends its snapshot again on a reconnect costs one read, not two. A hidden page
        // reads nothing for them: one read when the person is back covers them all.
        // Replaced plugins start the watch over: one with a snapshot says so itself, any other lost what changed meanwhile.
        const returns = Connection.returns(client)
        const missed = snapshots === 0 ? Stream.merge(returns, Stream.drop(client.generations, 1)) : returns
        const news = Stream.merge(events, missed).pipe(
          settled({ ...settle, hold: PageVisibility.shown }),
          Stream.catch(() => Stream.unwrap(opened.open.pipe(Effect.as(poll)))),
          Stream.mapEffect(() => read),
        )
        const mount = Stream.fromEffect(opened.await.pipe(Effect.andThen(read))).pipe(
          Stream.concat(
            Stream.unwrap(
              Ref.modify(mountRead, state => [state.early > snapshots, { answered: true, early: state.early }]).pipe(
                Effect.map(early => (early ? Stream.fromEffect(PageVisibility.shown.pipe(Effect.andThen(read))) : Stream.empty)),
              ),
            ),
          ),
        )

        return Stream.merge(news, mount)
      })
    }),
  )
