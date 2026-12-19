import { encodedOperation, type TransportClient } from '@notrecode/transport/client'
import { Effect, type Schema, Stream } from 'effect'

/** A read the page asks once and keeps until the server says it changed. */
export interface FollowedRead {
  /** The read, by operation id (`config.get`). */
  readonly read: string
  /** The subscription each of whose events may change it (`config.changes`). */
  readonly changes: string
  /** Its input when not `{}`: `runs.watch` replays its journal unless asked `{ fromNow: true }`. */
  readonly changesInput?: Schema.Json
  /**
   * Which of its events change it, when not every one: a run's tool calls leave who works on what as it was. Only the
   * follow's own subscription asks it; a view of that subscription then drops nothing.
   */
  readonly changedBy?: (event: Schema.Json) => boolean
  /** The prefix of the writes that change it (`config.`): the event of the page's own write arrives after its next read. */
  readonly writes: string
}

type Invalidate = NonNullable<TransportClient['invalidate']>

interface Follows {
  readonly follows: Array<FollowedRead>
  readonly listen: (follow: FollowedRead) => Effect.Effect<void>
}

// Keyed by the connection's `invalidate`: each client a view gets wraps the page's and passes it on unchanged.
const pageFollows = new WeakMap<Invalidate, Follows>()

/**
 * Every view of the page shares one answer per followed read and input (`keep`), dropped by its change event, a write
 * of it, a reconnect (the events sent meanwhile are gone) and a new kernel generation (a plugin and its defaults). A view
 * following the change events itself drops it before it sees the event, so its next read is fresh; the page's own
 * follower drops it for the views that follow nothing. Each domain names its reads with `followRead`.
 */
export const followReads = Effect.fn('follow reads')(function* (client: TransportClient) {
  const invalidate = client.invalidate
  if (invalidate === undefined) return client
  const scope = yield* Effect.scope
  const follows: Array<FollowedRead> = []
  const followed = (operation: string) => follows.some(follow => follow.read === operation)
  const drop = (matching: (follow: FollowedRead) => boolean) => {
    const dropped = follows.filter(matching).map(follow => follow.read)
    return dropped.length === 0 ? Effect.void : invalidate({ operations: dropped })
  }
  const dropWritten = (operation: string) => drop(follow => operation !== follow.read && operation.startsWith(follow.writes))
  const dropChanged = (operation: string) => drop(follow => follow.changes === operation && follow.changedBy === undefined)

  const listen = (follow: FollowedRead) =>
    client.stream(encodedOperation(follow.changes, 'subscription'), follow.changesInput ?? {}).pipe(
      Stream.runForEach(event => (follow.changedBy === undefined || follow.changedBy(event) ? invalidate({ operations: [follow.read] }) : Effect.void)),
      Effect.ignore,
      Effect.forkIn(scope),
      Effect.asVoid,
    )
  pageFollows.set(invalidate, { follows, listen })
  // The first element of each is the state the page connected in; each later one may have changed what was read.
  yield* Stream.merge(
    Stream.drop(client.generations, 1),
    client.status.pipe(
      Stream.filter(status => status === 'connected'),
      Stream.drop(1),
    ),
  ).pipe(
    Stream.runForEach(() => drop(() => true)),
    Effect.forkScoped,
  )

  const wrapped: TransportClient = {
    ...client,
    invoke: (operation, input, requestOptions) =>
      operation.kind === 'query' && followed(operation.id)
        ? client.invoke(operation, input, { ...requestOptions, keep: true })
        : client.invoke(operation, input, requestOptions).pipe(Effect.tap(() => (operation.kind === 'query' ? Effect.void : dropWritten(operation.id)))),
    invokeById: (operation, input, requestOptions) =>
      followed(operation)
        ? client.invokeById(operation, input, { ...requestOptions, readOnly: true, keep: true })
        : client
            .invokeById(operation, input, requestOptions)
            .pipe(Effect.tap(() => (requestOptions?.readOnly === true ? Effect.void : dropWritten(operation)))),
    stream: (operation, input, streamOptions) => client.stream(operation, input, streamOptions).pipe(Stream.tap(() => dropChanged(operation.id))),
  }

  return wrapped
})

/**
 * Follows one read on the page's client (`followReads`) from now on; the same read on the same change events again
 * changes nothing. A client the page did not follow reads as before.
 */
export const followRead = (options: { readonly client: TransportClient; readonly follow: FollowedRead }): Effect.Effect<void> =>
  Effect.suspend(() => {
    const page = options.client.invalidate === undefined ? undefined : pageFollows.get(options.client.invalidate)
    const follow = options.follow
    if (page === undefined || page.follows.some(known => known.read === follow.read && known.changes === follow.changes)) return Effect.void
    page.follows.push(follow)
    return page.listen(follow)
  })
