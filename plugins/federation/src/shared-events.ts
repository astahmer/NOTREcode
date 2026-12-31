import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesWatch, type ThreadsEvent, threadsWatch } from '@notrecode/threads/contracts'
import { Context, Effect, Match, Option, Queue, Schema, Stream } from 'effect'
import { FederatedRequest, resourcesResolve } from './contracts.ts'
import { FederationStorageFailure, HostUnreachable, InvalidRecord, PeerCallFailed, UnknownResource } from './errors.ts'
import { allowPeerOperations, peersWatch } from './peer-contracts.ts'
import { ResourceId, ResourceIds } from './resources.ts'

/**
 * Domain-neutral fan-out of *invalidations* across peer watches: the bridge a shared thread rides, never a second bus.
 *
 * A topic source is registered at setup by its literal topic, the resource kind it serves and a typed stream factory.
 * Every element it carries is a `Snapshot` (read the authoritative state now), a `Changed` (something about the resource
 * changed; read it again through the operation that already authorizes the read) or a `Resync` (the reader fell behind or
 * the source cannot resume; read the authoritative state and do not expect the missed elements). Nothing but the
 * resource id, the topic id and an optional cursor ever leaves a source, so a value that would need authorization is
 * always re-read through the operation that has it, and a peer never receives a raw bus row.
 */

/** How many topics one shared watch may name: a bounded selector, so one subscription cannot enumerate a domain. */
const maxSharedTopics = 8

/** How many invalidations one subscriber may lag behind before the bridge sheds the backlog for a `Resync`. */
const defaultCapacity = 32

/** One topic id, written like a resource kind: lowercase words, so a selector stays readable on the wire. */
const SharedTopicId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/))
type SharedTopicId = typeof SharedTopicId.Type

/**
 * A source's own resume position, as an opaque short string (a message `seq`, a run id): bounded and carrying nothing a
 * reader could not already name, because it travels to every subscriber of the topic.
 */
const SharedCursor = Schema.String.check(Schema.isMaxLength(120))

/** Why a subscriber must re-read: the source cannot resume, the resource moved, or the subscriber lagged. */
const ResyncReason = Schema.Literals(['reconnect', 'move', 'lag'])
type ResyncReason = typeof ResyncReason.Type

/**
 * What one shared watch asks for: one qualified resource and the topics it subscribes to. The caller never names the
 * operation a topic reads: the source registered for the topic decides that at setup.
 */
export const SharedSelector = Schema.Struct({
  resource: ResourceId,
  topics: Schema.Array(SharedTopicId)
    .check(Schema.isMinLength(1), Schema.isMaxLength(maxSharedTopics))
    .annotate({
      description: `The topics to watch on this resource, at most ${maxSharedTopics}, each served by a source registered for the resource's kind.`,
    }),
})
export type SharedSelector = typeof SharedSelector.Type

/** What a registered source publishes: the invalidation, before the bridge stamps the resource and the topic on it. */
const SharedChange = Schema.Union([
  Schema.TaggedStruct('Snapshot', { cursor: Schema.optionalKey(SharedCursor) }),
  Schema.TaggedStruct('Changed', { cursor: Schema.optionalKey(SharedCursor) }),
  Schema.TaggedStruct('Resync', { reason: ResyncReason }),
])
type SharedChange = typeof SharedChange.Type

/** What a subscriber receives: the same invalidation, bound to the resource and the topic it came from. */
export const SharedEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', { resource: ResourceId, topic: SharedTopicId, cursor: Schema.optionalKey(SharedCursor) }),
  Schema.TaggedStruct('Changed', { resource: ResourceId, topic: SharedTopicId, cursor: Schema.optionalKey(SharedCursor) }),
  Schema.TaggedStruct('Resync', { resource: ResourceId, topic: SharedTopicId, reason: ResyncReason }),
])
export type SharedEvent = typeof SharedEvent.Type

/** A watch named a topic no registered source serves, repeated a topic, or handed a source a resource it cannot serve. */
export class SharedEventRefused extends Schema.TaggedError<SharedEventRefused>()('SharedEventRefused', {
  topic: Schema.String,
  reason: Schema.String,
  hint: Schema.String,
}) {}

/** Two registered sources claimed one topic: setup fails instead of silently preferring one of them. */
export class SharedSourceConflict extends Schema.TaggedError<SharedSourceConflict>()('SharedSourceConflict', {
  topic: Schema.String,
  first: Schema.String,
  second: Schema.String,
  hint: Schema.String,
}) {}

const SharedEventFailure = Schema.Union([SharedEventRefused, UnknownResource, HostUnreachable, InvalidRecord, FederationStorageFailure, PeerCallFailed])
type SharedEventFailure = typeof SharedEventFailure.Type

/** One topic of one resource kind, opened for the exact resource a subscriber is authorized for. */
export interface SharedEventSource {
  readonly topic: string
  /** The resource kind this topic invalidates: a selector naming another kind is refused before the source opens. */
  readonly resourceKind: string
  /**
   * The invalidations of `options.resource`, a resource the bridge has already qualified and matched to this source's
   * kind. A source that cannot serve the resource it is handed fails with `SharedEventRefused` instead of opening.
   */
  readonly open: (options: { readonly resource: string; readonly kernel: KernelShape }) => SharedChangeStream
}

type SharedChangeStream = Stream.Stream<SharedChange, SharedEventRefused>

/**
 * The sources a composition root registers at setup, on top of the built-in `thread` and `messages` ones. The default is
 * empty, so a plugin that registers nothing behaves exactly as before, and the reference is what lets a plugin ship a
 * topic without adding an operation for it.
 */
export const SharedEventSources = Context.Reference<ReadonlyArray<SharedEventSource>>('notrecode/federation/SharedEventSources', {
  defaultValue: () => [],
})

const refused = (topic: string, reason: string, hint: string) => new SharedEventRefused({ topic, reason, hint })

const boundThread = (resource: string) => {
  const parsed = ResourceIds.parse(resource)
  if (parsed === undefined) {
    return refused(
      'thread',
      `${resource} is not a thread resource id`,
      'watch a notre://<owner>/thread/<id> resource; another kind names the topics its own source registered',
    )
  }
  return parsed
}

/**
 * One `threads.watch` event as an invalidation of `thread`: the first snapshot is the subscribe invalidation, a later
 * one is the watch telling its reader it fell behind, an upsert or removal of this thread is a change, and any other
 * thread's row is dropped rather than forwarded.
 */
const threadChange = (thread: string, started: boolean, event: ThreadsEvent): ReadonlyArray<SharedChange> =>
  Match.valueTags(event, {
    Snapshot: (): ReadonlyArray<SharedChange> => [started ? { _tag: 'Resync', reason: 'lag' } : { _tag: 'Snapshot' }],
    Upserted: (upserted): ReadonlyArray<SharedChange> => (upserted.thread.id === thread ? [{ _tag: 'Changed' }] : []),
    Removed: (removed): ReadonlyArray<SharedChange> => (removed.thread === thread ? [{ _tag: 'Changed' }] : []),
    // The snapshot that follows a Gone is the resync; a bookmark changes no row.
    Gone: (): ReadonlyArray<SharedChange> => [],
    Bookmark: (): ReadonlyArray<SharedChange> => [],
  })

/**
 * The `thread` topic: one bare invalidation on subscribe, then one per change of exactly this thread. The source's own
 * snapshot is the subscribe invalidation, so the bridge never invents one ahead of the read; a later snapshot means the
 * watch could not resume (`threads.watch` re-reads the whole list when it lags) and is one `Resync` for the reader to
 * re-read. Every other thread's row is ignored, so a subscription never leaks the shape of the installation's thread
 * list.
 */
const threadInvalidations: SharedEventSource = {
  topic: 'thread',
  resourceKind: 'thread',
  open: ({ resource, kernel }) => {
    const parsed = boundThread(resource)
    if (parsed instanceof SharedEventRefused) return Stream.fail(parsed)
    return kernel.stream(threadsWatch, {}).pipe(
      // The watch subscribes before its first read, so its own snapshot is the subscribe invalidation; a later one is
      // the watch re-reading because it could not resume.
      Stream.mapAccum(
        () => false,
        (started, event) => [started || event._tag === 'Snapshot', threadChange(parsed.thread, started, event)] as const,
      ),
      // A read that fails while the topic is open is one invalidation to re-read, never a silent gap.
      Stream.catch(() => Stream.succeed<SharedChange>({ _tag: 'Resync', reason: 'reconnect' })),
    )
  },
}

/**
 * The `messages` topic: the exact thread's `messages.watch`, reduced to its cursors. The snapshot's messages and every
 * delta's message stay behind; a subscriber re-reads them through `messages.list`, which is where the grant lives.
 */
const messageInvalidations: SharedEventSource = {
  topic: 'messages',
  resourceKind: 'thread',
  open: ({ resource, kernel }) => {
    const parsed = boundThread(resource)
    if (parsed instanceof SharedEventRefused) return Stream.fail(parsed)
    // The resource id, never the host's local thread id: a peer request authorizes the read against the resource the
    // grant covers, and the watch's own route maps it to the local thread.
    // One message is the least a watch opens on: only its cursor leaves here.
    return kernel.stream(messagesWatch, { thread: resource, tail: 1 }).pipe(
      Stream.map((event): SharedChange =>
        event._tag === 'Snapshot' ? { _tag: 'Snapshot', cursor: String(event.cursor) } : { _tag: 'Changed', cursor: String(event.cursor) },
      ),
      // A read that fails while the topic is open is one invalidation to re-read, never a silent gap.
      Stream.catch(() => Stream.succeed<SharedChange>({ _tag: 'Resync', reason: 'reconnect' })),
    )
  },
}

/** The topics every installation serves, before whatever a composition root registered on top of them. */
const builtinSharedEventSources: ReadonlyArray<SharedEventSource> = [threadInvalidations, messageInvalidations]

const stamped = (resource: string, topic: string, change: SharedChange): SharedEvent =>
  Match.valueTags(change, {
    Snapshot: (snapshot): SharedEvent =>
      snapshot.cursor === undefined ? { _tag: 'Snapshot', resource, topic } : { _tag: 'Snapshot', resource, topic, cursor: snapshot.cursor },
    Changed: (changed): SharedEvent =>
      changed.cursor === undefined ? { _tag: 'Changed', resource, topic } : { _tag: 'Changed', resource, topic, cursor: changed.cursor },
    Resync: (resync): SharedEvent => ({ _tag: 'Resync', resource, topic, reason: resync.reason }),
  })

/**
 * The topics a selector binds, resolved before any source opens: an unknown topic, a repeated one, or a topic whose
 * source serves another resource kind is refused here rather than half-way through a stream. Pure, so the refusal is a
 * value the caller decides on before anything is acquired.
 */
type BoundSelector =
  | { readonly _tag: 'Bound'; readonly sources: ReadonlyArray<SharedEventSource> }
  | { readonly _tag: 'Refused'; readonly error: SharedEventRefused }

const bindSelector = (sources: ReadonlyMap<string, SharedEventSource>, selector: SharedSelector): BoundSelector => {
  const parsed = ResourceIds.parseAny(selector.resource)
  const known = [...sources.keys()].sort().join(', ')
  const distinct = new Set(selector.topics)
  if (distinct.size !== selector.topics.length) {
    return {
      _tag: 'Refused',
      error: refused(
        '-',
        `the topics of one watch must be distinct, got ${selector.topics.join(', ')}`,
        `name each topic once; this installation serves ${known}`,
      ),
    }
  }
  const bound: Array<SharedEventSource> = []
  for (const topic of selector.topics) {
    const source = sources.get(topic)
    if (source === undefined) {
      return {
        _tag: 'Refused',
        error: refused(topic, `${topic} is not a topic this installation serves`, `this installation serves ${known}; ask its owner which topics it shares`),
      }
    }
    if (parsed === undefined || parsed.kind !== source.resourceKind) {
      return {
        _tag: 'Refused',
        error: refused(
          topic,
          `${topic} invalidates a ${source.resourceKind} resource, not ${selector.resource}`,
          `watch ${topic} on a ${source.resourceKind} resource, or name a topic registered for this kind`,
        ),
      }
    }
    bound.push(source)
  }
  return { _tag: 'Bound', sources: bound }
}

export interface SharedEventFanOutOptions {
  readonly sources: ReadonlyMap<string, SharedEventSource>
  readonly selector: SharedSelector
  readonly kernel: KernelShape
  /** How many invalidations one subscriber may lag behind before the backlog is shed. Default 32. */
  readonly capacity?: number | undefined
}

/**
 * What either half of the contract answers: this installation's sources, or the peer's own watch of the same selector.
 * Declared once so a routing branch and a refusal are the same stream type to the kernel, not a union of two.
 */
type SharedEventRun = Stream.Stream<SharedEvent, SharedEventFailure | InvokeError, Kernel>

const asSharedEventRun = <E extends SharedEventFailure | InvokeError>(stream: Stream.Stream<SharedEvent, E, never>): SharedEventRun => stream

/** Whether this installation hosts `resource` right now, from the same answer every routed call reads. */
const hostedHere = (kernel: KernelShape, resource: string) =>
  kernel.invoke(resourcesResolve, { resource }).pipe(
    Effect.map(location => location._tag === 'Local'),
    Effect.orElseSucceed(() => false),
  )

const decodeSharedEvent = Schema.decodeUnknownEffect(Schema.toCodecJson(SharedEvent))

/**
 * The invalidations of one resource, for a peer that holds a grant on it: internal, and never a caller-selected
 * operation, since a topic names the source registered for it at setup. The grant is `peers.events.watch` on exactly this
 * resource (the host checks it before the kernel sees the input), bundled with the read and watch verbs a reader re-reads
 * with, because this operation only ever says *that* something changed.
 */
const peersEventsWatch = defineOperation({
  id: 'peers.events.watch',
  kind: 'subscription',
  description:
    'Streams the invalidations of one resource for the topics another installation subscribed to: `Snapshot` on subscribe, `Changed` per change and `Resync` when the reader must re-read. Internal: another installation calls it, and its grant is `peers.events.watch` on that exact resource, bundled with the read and watch verbs a reader re-reads with. It carries the resource id, the topic id and an optional cursor, never the values behind them.',
  input: SharedSelector,
  output: SharedEvent,
  error: SharedEventFailure,
})

/**
 * The same invalidations for a caller of this installation: the topics of one resource, watched here when this
 * installation hosts it and through the peer holding the same grant when it does not. A peer's own request is always
 * answered from the sources here, never routed back out.
 */
export const eventsSharedWatch = defineOperation({
  id: 'federation.events.watch',
  kind: 'subscription',
  description:
    'Live invalidations for the topics of one shared resource: `Snapshot` on subscribe, `Changed` per change, `Resync` when a reader must re-read. Domain-neutral: each topic names a source registered at setup, and nothing but the resource id, the topic id and an optional cursor travels, so every value is re-read through the read operation that already authorizes it. Local calls watch this installation; a resource hosted elsewhere is watched through the other installation holding the same grant.',
  input: SharedSelector,
  output: SharedEvent,
  error: SharedEventFailure,
})

export interface SharedEventsOptions {
  /** The sources a composition root registers on top of the built-in `thread` and `messages` ones. */
  readonly sources?: ReadonlyArray<SharedEventSource> | undefined
  /** How many invalidations one subscriber may lag behind before the backlog is shed. Default 32. */
  readonly capacity?: number | undefined
}

/** One topic has one source: two plugins claiming the same topic fail setup rather than silently preferring one. */
const registeredSources = Effect.fn('shared events register sources')(function* (extra: ReadonlyArray<SharedEventSource>) {
  const byTopic = new Map<string, SharedEventSource>()
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- registration is ordered: the first conflict is the one reported
  for (const source of [...builtinSharedEventSources, ...extra]) {
    const existing = byTopic.get(source.topic)
    if (existing !== undefined) {
      return yield* new SharedSourceConflict({
        topic: source.topic,
        first: existing.resourceKind,
        second: source.resourceKind,
        hint: `keep the ${source.topic} topic in one plugin only, then reload; a topic is registered once, by the source that serves it`,
      })
    }
    byTopic.set(source.topic, source)
  }

  return byTopic
})

/**
 * The bridge, what it contributes and the plugin that owns it: the built-in `thread` and `messages` topics plus whatever
 * a composition root registers through `SharedEventSources`. A plugin that adds a topic needs no operation of its own:
 * registering the source is the whole of the extension.
 */
export class SharedEvents {
  /**
   * One subscriber's stream: every topic it asked for, fanned into one bounded queue. The queue is the bound — a
   * subscriber that stops reading sheds its backlog and is told `Resync` instead of growing, and each subscriber owns
   * its own source subscriptions, so a slow peer never reads for a fast one. Nothing is opened until the stream starts,
   * and everything closes with it.
   */
  static readonly fanOut = (options: SharedEventFanOutOptions): Stream.Stream<SharedEvent, SharedEventRefused> =>
    Stream.scoped(
      Stream.unwrap(
        Effect.gen(function* () {
          const bound = bindSelector(options.sources, options.selector)
          if (bound._tag === 'Refused') return yield* bound.error
          const capacity = Math.max(1, options.capacity ?? defaultCapacity)
          const resource = options.selector.resource
          const queue = yield* Queue.bounded<SharedEvent>(capacity)
          const offer = (event: SharedEvent) =>
            Effect.gen(function* () {
              const size = yield* Queue.size(queue)
              if (size < capacity) return yield* Queue.offer(queue, event)
              // Shed the backlog whole: the reader re-reads the authoritative state, and one `Resync` stands for the gap.
              yield* Queue.takeAll(queue)
              return yield* Queue.offer(queue, { _tag: 'Resync', resource, topic: event.topic, reason: 'lag' })
            })
          yield* Effect.forEach(
            bound.sources,
            source =>
              source.open({ resource, kernel: options.kernel }).pipe(
                // A source that cannot resume, or fails while open, ends on one invalidation to re-read: never a silent gap.
                Stream.catch(() => Stream.succeed<SharedChange>({ _tag: 'Resync', reason: 'reconnect' })),
                Stream.map(change => stamped(resource, source.topic, change)),
                Stream.runForEach(offer),
                Effect.forkScoped,
              ),
            { discard: true },
          )

          return Stream.fromQueue(queue)
        }),
      ),
    )

  /**
   * What the plugin contributes: the two operations' implementations and the peer allowlist entry for every resource kind
   * a registered source serves. A grant therefore names `peers.events.watch` on a thread (or on whatever kind a plugin
   * added) explicitly, and no read grant implies it.
   */
  static readonly contributions = Effect.fn('shared events contributions')(function* (options: SharedEventsOptions = {}) {
    const extra = yield* SharedEventSources
    const sources = yield* registeredSources(extra)

    const capacity = options.capacity ?? defaultCapacity
    const kinds = [...new Set([...sources.values()].map(source => source.resourceKind))].sort()
    return [
      // The watch is granted by name on the exact resource kind a source serves: this is not a read capability.
      allowPeerOperations({
        name: 'shared-events',
        entries: kinds.map(kind => ({ operation: peersEventsWatch.id, resourceKind: kind, resourceField: 'resource' })),
      }),

      contribute(peersEventsWatch).impl({
        name: 'sources',
        strength: 'default',
        run: input =>
          Stream.unwrap(
            Effect.gen(function* () {
              const kernel = yield* Kernel
              // A peer only ever reads this installation's own sources: another host's values are never ingested here.
              if (!(yield* hostedHere(kernel, input.resource))) {
                return asSharedEventRun(
                  Stream.fail(
                    refused(
                      '-',
                      `this installation does not host ${input.resource}`,
                      'subscribe to the installation its owner-signed host record names; a moved resource is answered with that record',
                    ),
                  ),
                )
              }

              return asSharedEventRun(SharedEvents.fanOut({ sources, selector: input, kernel, capacity }))
            }),
          ),
      }),

      contribute(eventsSharedWatch).impl({
        name: 'route',
        strength: 'default',
        run: input =>
          Stream.unwrap(
            Effect.gen(function* () {
              const kernel = yield* Kernel
              // A peer's own request is served here: routing it back out would loop the same scope around the fleet.
              const servingPeer = Option.isSome(yield* Effect.serviceOption(FederatedRequest))
              if (servingPeer || (yield* hostedHere(kernel, input.resource))) {
                return asSharedEventRun(SharedEvents.fanOut({ sources, selector: input, kernel, capacity }))
              }

              return asSharedEventRun(
                kernel.stream(peersWatch, { resource: input.resource, operation: peersEventsWatch.id, input }).pipe(
                  Stream.mapEffect(json =>
                    decodeSharedEvent(json).pipe(
                      Effect.mapError(
                        error =>
                          new InvalidRecord({
                            reason: `the installation hosting the resource answered an invalidation this one cannot read: ${error.message}`,
                            hint: 'both installations must run the same @notrecode/federation contract; update the lagging one and resubscribe',
                          }),
                      ),
                    ),
                  ),
                ),
              )
            }),
          ),
      }),
    ]
  })

  /**
   * The bridge as its own plugin, so an installation that serves topics loads one plugin for both operations. A
   * composition root that already loads federation contributes `contributions()` from its own setup instead: one plugin
   * owns the two operations, never both.
   */
  static readonly plugin = (options: SharedEventsOptions = {}) =>
    definePlugin({
      id: 'federation.shared-events',
      version: '0.1.0',
      operations: [eventsSharedWatch, peersEventsWatch],
      setup: SharedEvents.contributions({ capacity: options.capacity }).pipe(Effect.provideService(SharedEventSources, options.sources ?? [])),
    })
}
