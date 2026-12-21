import { Context, Effect, Layer, Queue, Schedule, Schema, type Scope, Semaphore, Stream } from 'effect'
import type { BusLagged } from './contracts.ts'

/** A named, typed feed. The schema encodes values for transports that cross a process boundary. */
export interface EventTopic<A> {
  readonly name: string
  readonly schema: Schema.Codec<A, unknown>
}

export const EventTopic = {
  make: <A>(options: { readonly name: string; readonly schema: Schema.Codec<A, unknown> }): EventTopic<A> => ({ name: options.name, schema: options.schema }),
}

export type Delivery<A> = { readonly _tag: 'Event'; readonly offset: number; readonly value: A } | BusLagged

/** One record of a cross-process transport: a topic, the JSON of the value and the offset the transport assigned. */
export interface BusRecord {
  readonly offset: number
  readonly topic: string
  readonly payload: string
}

export class BusTransportFailure extends Schema.TaggedError<BusTransportFailure>()('BusTransportFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Where a cross-process bus writes and reads records. Every process sharing the transport sees every record in one
 * offset order. A bus ingests its own appends at once (catching up on other processes' records before them), so local
 * subscribers see a publish before the publisher continues, and every subscriber still sees transport order.
 */
export interface BusTransport {
  readonly name: string
  /** The newest offset; a bus starts reading after it, so a new process never replays history. */
  readonly head: Effect.Effect<number, BusTransportFailure>
  /** Returns the offset the transport assigned: greater than every offset before it. */
  readonly append: (record: { readonly topic: string; readonly payload: string }) => Effect.Effect<number, BusTransportFailure>
  /** Records after `offset`, oldest first, at most `limit`. */
  readonly readAfter: (offset: number, limit: number) => Effect.Effect<ReadonlyArray<BusRecord>, BusTransportFailure>
  /** Returns when another process may have appended records: a server push or the poll interval. */
  readonly wait: Effect.Effect<void>
  /** Applies the transport's retention; returns how many records it dropped. */
  readonly prune: Effect.Effect<number, BusTransportFailure>
}

interface SubscribeOptions {
  /**
   * Start after this offset instead of at the head: the last `offset` the subscriber saw. A transport that still holds
   * the records replays them first, with the same offsets, so a client that comes back gets every event once. A range
   * the transport or the topic's log dropped arrives as one `Lagged` before the retained events.
   */
  readonly after?: number | undefined
}

export interface EventBusShape {
  /** `in-process`, or the transport name (`sqlite`, …). */
  readonly backend: string
  /**
   * The bus offset of the newest record this bus knows: a subscriber that starts after it misses nothing published from
   * now on. A caller that starts a turn and then subscribes passes it as `after`, so the turn's events are replayed even
   * when the subscription attaches later (a remote turn's socket race, `agent.run`'s `eventsFrom`).
   */
  readonly head: Effect.Effect<number>
  /** Never fails: a value that cannot reach the transport is logged and dropped; watchers reconcile from their store. */
  readonly publish: <A>(topic: EventTopic<A>, value: A) => Effect.Effect<void>
  /**
   * Starts delivery at the current head, or after `options.after` (a resume cursor). Open it before reading a snapshot,
   * so nothing committed after the read is missed. Memory is bounded by the topic capacity; a subscriber that falls
   * further behind gets one `Lagged`.
   */
  readonly subscribe: <A>(topic: EventTopic<A>, options?: SubscribeOptions) => Effect.Effect<Stream.Stream<Delivery<A>>, never, Scope.Scope>
}

export class EventBus extends Context.Service<EventBus, EventBusShape>()('notrecode/events-bus/EventBus') {}

const defaultCapacity = 1_024
const defaultBatchSize = 256

interface Entry {
  readonly offset: number
  readonly value: unknown
}

/**
 * The bounded log of one topic in this process. Every subscriber reads it with its own cursor, so a slow subscriber
 * holds no queue: it falls behind the evicted range and gets a `Lagged`.
 */
interface TopicLog {
  readonly name: string
  readonly decode: (payload: string) => Effect.Effect<unknown, Schema.SchemaError>
  /** The topic's own codec, written for whatever value a typed publish handed it: the log is erased per topic. */
  readonly encode: <Value>(value: Value) => Effect.Effect<string, Schema.SchemaError>
  readonly entries: Array<Entry>
  /** Offset of the newest entry evicted for capacity; a cursor below it lagged. */
  evictedThrough: number
  head: number
  /**
   * One wake-up per subscriber, capacity 1 and sliding: a waiting subscriber needs to know that something arrived, not
   * what. Each its own, since a capacity-1 PubSub shared its one slot: a subscriber that was not pulling kept it full,
   * and one waiting meanwhile slept through every later event (multiplayer M76: a composer missed the other's edit).
   */
  readonly wakers: Set<Queue.Queue<void>>
}

const append = (log: TopicLog, capacity: number, entry: Entry) => {
  log.entries.push(entry)
  if (log.entries.length > capacity) log.evictedThrough = log.entries.shift()?.offset ?? log.evictedThrough
  log.head = entry.offset
  for (const waker of log.wakers) Queue.offerUnsafe(waker, undefined)
}

/** Index of the first entry after `cursor` (entries are in offset order). */
const firstAfter = (entries: ReadonlyArray<Entry>, cursor: number) => {
  let low = 0
  let high = entries.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if ((entries[middle]?.offset ?? Number.POSITIVE_INFINITY) <= cursor) low = middle + 1
    else high = middle
  }
  return low
}

const read = <A>(log: TopicLog, cursor: number) => {
  const lagged = cursor < log.evictedThrough
  const from = lagged ? log.evictedThrough : cursor
  const events = log.entries.slice(firstAfter(log.entries, from)).map(
    // SAFETY: the log of a topic only holds values its schema decoded or its typed publisher appended.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- erased per-topic storage
    entry => ({ _tag: 'Event' as const, offset: entry.offset, value: entry.value as A }),
  )
  const deliveries: ReadonlyArray<Delivery<A>> = lagged ? [{ _tag: 'Lagged', missedFrom: cursor + 1, resumeCursor: log.evictedThrough }, ...events] : events
  return { cursor: events.at(-1)?.offset ?? from, deliveries }
}

const makeLogs = (capacity: number) => {
  const logs = new Map<string, TopicLog>()
  const logFor = <A>(topic: EventTopic<A>) =>
    Effect.sync(() => {
      const existing = logs.get(topic.name)
      if (existing) return existing

      const json = Schema.fromJsonString(Schema.toCodecJson(topic.schema))
      const decode = Schema.decodeUnknownEffect(json)
      const encode = Schema.encodeUnknownEffect(json)
      const created: TopicLog = { name: topic.name, decode, encode, entries: [], evictedThrough: 0, head: 0, wakers: new Set() }
      const log = logs.get(topic.name) ?? created
      logs.set(topic.name, log)
      return log
    })

  const subscribe = <A>(topic: EventTopic<A>, options?: SubscribeOptions) =>
    Effect.gen(function* () {
      const log = yield* logFor(topic)
      const waker = yield* Queue.sliding<void>(1)
      yield* Effect.acquireRelease(
        Effect.sync(() => log.wakers.add(waker)),
        () => Effect.sync(() => log.wakers.delete(waker)),
      )

      let cursor = options?.after ?? log.head
      const next: Effect.Effect<ReadonlyArray<Delivery<A>>> = Effect.suspend(() => {
        const batch = read<A>(log, cursor)
        cursor = batch.cursor
        return batch.deliveries.length > 0 ? Effect.succeed(batch.deliveries) : Effect.andThen(Queue.take(waker), next)
      })
      return Stream.fromEffectRepeat(next).pipe(Stream.flattenIterable)
    })

  return { logs, logFor, subscribe, append: (log: TopicLog, entry: Entry) => append(log, capacity, entry) }
}

export interface InProcessOptions {
  /** Events each topic retains for slow subscribers before they lag. Default 1024. */
  readonly capacity?: number | undefined
}

const inProcess = (options: InProcessOptions = {}) =>
  Effect.sync(() => {
    const logs = makeLogs(options.capacity ?? defaultCapacity)
    let offset = 0
    const shape: EventBusShape = {
      backend: 'in-process',
      head: Effect.sync(() => offset),
      publish: (topic, value) =>
        Effect.map(logs.logFor(topic), log => {
          offset += 1
          logs.append(log, { offset, value })
        }),
      subscribe: logs.subscribe,
    }
    return shape
  })

interface TransportOptions extends InProcessOptions {
  readonly transport: BusTransport
  /** How often the transport's retention runs. Default one minute. */
  readonly pruneEveryMs?: number | undefined
  /** Records one read returns. A longer backlog is read in further batches, in offset order. Default 256. */
  readonly batchSize?: number | undefined
}

/** The history read when the transport fails: the subscriber continues live instead of replaying. */
const noRecords: ReadonlyArray<BusRecord> = []

const warnDropped = (topic: string) =>
  Effect.catchCause(cause =>
    Effect.logWarning(`events-bus: an event on ${topic} did not reach the transport; open watchers re-read their store on the next change or reconnect`, {
      cause: String(cause),
    }),
  )

/**
 * A bus over a transport. A publish appends its record, ingests the records other processes appended before it, then
 * its own value, so local subscribers see it at once and in transport order. One follower fiber per process reads the
 * rest back into the topic logs (records of topics nobody here subscribed to are skipped); `after` is the newest offset
 * this process ingested, so the follower never re-reads a local publish. Needs a scope: the follower lives as long as it.
 */
const overTransport = Effect.fn('over transport')(function* (options: TransportOptions) {
  const transport = options.transport
  const logs = makeLogs(options.capacity ?? defaultCapacity)
  const readBatch = options.batchSize ?? defaultBatchSize
  let after = yield* transport.head.pipe(Effect.orElseSucceed(() => 0))
  /** A publish and the follower both read past `after` and move it: one at a time, so no record is ingested twice. */
  const lock = yield* Semaphore.make(1)
  const ingest = (record: BusRecord) => {
    const log = logs.logs.get(record.topic)
    if (log === undefined) return Effect.void
    return log.decode(record.payload).pipe(
      Effect.map(value => logs.append(log, { offset: record.offset, value })),
      Effect.catch(error =>
        Effect.logWarning(`events-bus: skipped a ${record.topic} record that does not decode`, { offset: record.offset, error: error.message }),
      ),
    )
  }
  const ingestAll = (records: ReadonlyArray<BusRecord>) =>
    Effect.forEach(records, ingest, { discard: true }).pipe(
      Effect.map(() => {
        after = records.at(-1)?.offset ?? after
      }),
    )
  /** Ingests other processes' records between `after` and a local append's offset. */
  const catchUpTo = (own: number): Effect.Effect<void, BusTransportFailure> =>
    Effect.suspend(() =>
      after + 1 >= own
        ? Effect.void
        : Effect.flatMap(transport.readAfter(after, readBatch), records => {
            const before = records.filter(record => record.offset < own)
            const more = records.length > 0 && before.length === records.length
            return Effect.andThen(ingestAll(before), more ? catchUpTo(own) : Effect.void)
          }),
    )
  const poll = Effect.gen(function* () {
    const records = yield* transport.readAfter(after, readBatch).pipe(Effect.tap(ingestAll), Semaphore.withPermit(lock))
    if (records.length < readBatch) yield* transport.wait
  })
  yield* poll.pipe(
    Effect.catch(error => Effect.andThen(Effect.logWarning('events-bus: reading the transport failed; retrying', { error: error.message }), transport.wait)),
    Effect.forever,
    Effect.withSpan('events-bus follow', { attributes: { transport: transport.name } }),
    Effect.forkScoped,
  )
  yield* transport.prune.pipe(
    Effect.catch(error => Effect.logWarning('events-bus: retention failed; the next round retries', { error: error.message })),
    Effect.repeat(Schedule.spaced(options.pruneEveryMs ?? 60_000)),
    Effect.forkScoped,
  )

  /**
   * What a subscriber that starts after `from` missed: the transport's own records for this topic, decoded and
   * delivered with the offsets they were appended with, up to the head read when the subscription opened. Its range
   * the transport already pruned arrives as one `Lagged`, so the subscriber re-reads its own store instead of waiting
   * for events it will never see. Reads do not move `after`: only the follower and a publish do.
   */
  const history = <A>(topic: EventTopic<A>, from: number): Effect.Effect<ReadonlyArray<Delivery<A>>> =>
    Effect.gen(function* () {
      const log = yield* logs.logFor(topic)
      const head = yield* transport.head.pipe(Effect.orElseSucceed(() => from))
      const deliveries: Array<Delivery<A>> = []
      let cursor = from
      while (cursor < head) {
        const rows = yield* transport
          .readAfter(cursor, readBatch)
          .pipe(
            Effect.catch(error =>
              Effect.andThen(
                Effect.logWarning('events-bus: reading a subscriber’s history failed; it continues live', { error: error.message }),
                Effect.succeed(noRecords),
              ),
            ),
          )
        const first = rows[0]
        if (first === undefined) return deliveries
        if (deliveries.length === 0 && first.offset > from + 1) deliveries.push({ _tag: 'Lagged', missedFrom: from + 1, resumeCursor: first.offset - 1 })
        yield* Effect.forEach(
          rows,
          row =>
            row.topic !== topic.name || row.offset > head
              ? Effect.void
              : log.decode(row.payload).pipe(
                  Effect.map(value =>
                    deliveries.push({
                      _tag: 'Event' as const,
                      offset: row.offset,
                      // SAFETY: the record was appended by this topic's publisher, so it holds this topic's value.
                      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- erased per-topic storage
                      value: value as A,
                    }),
                  ),
                  Effect.catch(error =>
                    Effect.logWarning(`events-bus: skipped a ${topic.name} record that does not decode`, { offset: row.offset, error: error.message }),
                  ),
                ),
          { discard: true },
        )
        cursor = rows.at(-1)?.offset ?? head
      }

      return deliveries
    })
  const resumed = <A>(topic: EventTopic<A>, from: number) =>
    Effect.gen(function* () {
      const deliveries = yield* history(topic, from)

      const last = deliveries.flatMap(delivery => (delivery._tag === 'Event' ? [delivery.offset] : [])).at(-1) ?? from
      return Stream.concat(Stream.fromIterable(deliveries), yield* logs.subscribe(topic, { after: last }))
    })
  const subscribe = <A>(topic: EventTopic<A>, options?: SubscribeOptions) =>
    options?.after === undefined ? logs.subscribe(topic) : resumed(topic, options.after)
  const shape: EventBusShape = {
    backend: transport.name,
    // The transport's own newest offset: what a subscriber starting now misses nothing after. The topic logs' heads would
    // also do, but a topic nobody published yet has none, and reading from 0 would replay the transport's whole history.
    head: transport.head.pipe(Effect.orElseSucceed(() => 0)),
    publish: (topic, value) =>
      Effect.gen(function* () {
        const log = yield* logs.logFor(topic)
        const payload = yield* log.encode(value)
        yield* Effect.gen(function* () {
          const offset = yield* transport.append({ topic: topic.name, payload })
          const caughtUp = yield* catchUpTo(offset).pipe(
            Effect.as(true),
            Effect.catch(error =>
              Effect.as(Effect.logWarning('events-bus: catching up before a local publish failed; the follower delivers it', { error: error.message }), false),
            ),
          )
          if (!caughtUp) return
          logs.append(log, { offset, value })
          after = offset
        }).pipe(Semaphore.withPermit(lock))
      }).pipe(warnDropped(topic.name)),
    subscribe,
  }
  return shape
})

/** The two buses a runtime can hand its plugins; the runtime owns the instance, so every plugin in it shares one feed. */
export const EventBuses = {
  inProcess,
  overTransport,
  layerInProcess: (options: InProcessOptions = {}) => Layer.effect(EventBus, inProcess(options)),
  layerTransport: (options: TransportOptions) => Layer.effect(EventBus, overTransport(options)),
}
