import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { SqlClient } from 'effect/sql'
import {
  type BusTransport,
  type Delivery,
  EventBus,
  type EventBusShape,
  EventBuses,
  EventTopic,
  layerSqlite,
  memoryTransport,
  sqliteTransport,
} from '../src/index.ts'

const Tick = Schema.Struct({ n: Schema.Number })
const ticks = EventTopic.make({ name: 'test.ticks', schema: Tick })
const other = EventTopic.make({ name: 'test.other', schema: Tick })

const values = (deliveries: ReadonlyArray<Delivery<{ readonly n: number }>>) =>
  deliveries.map(delivery => (delivery._tag === 'Event' ? delivery.value.n : `lagged ${delivery.missedFrom}..${delivery.resumeCursor}`))

const temporaryFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'bus.db')
}).pipe(Effect.provide(NodeServices.layer))

/**
 * A bus over its own connection to `filename`, as another process opens it. `follow: false` parks its follower after
 * its first read; `parked` returns once it did, so only a publish's own ingest can deliver after that.
 */
const sqliteBus = (options: { readonly filename: string; readonly follow: boolean }) =>
  Effect.gen(function* () {
    const transport = yield* sqliteTransport({ pollIntervalMs: 5 }).pipe(
      Effect.provide(yield* Layer.build(SqlitePlatform.node({ filename: options.filename }))),
    )
    const parked = yield* Deferred.make<void>()
    const parking: BusTransport = { ...transport, wait: Effect.andThen(Deferred.succeed(parked, undefined), Effect.never) }
    const bus = yield* EventBuses.overTransport({ transport: options.follow ? transport : parking })
    if (!options.follow) yield* Deferred.await(parked)

    return bus
  })

const offsets = (deliveries: ReadonlyArray<Delivery<{ readonly n: number }>>) =>
  deliveries.map(delivery => (delivery._tag === 'Event' ? [delivery.offset, delivery.value.n] : ['lagged', delivery.missedFrom]))

const isLast = (n: number) => (delivery: Delivery<{ readonly n: number }>) => delivery._tag === 'Event' && delivery.value.n === n

const AgentEvent = Schema.Struct({ kind: Schema.String, text: Schema.optional(Schema.String) })
const agentEvents = EventTopic.make({ name: 'test.agent', schema: AgentEvent })

/**
 * What a terminal would print for a scripted turn: the runner writes a status line after some events, the printer
 * prints each event when it pulls it. The printer pulls right after each publish, so an event that is not in the local
 * log yet would hang the pull (and the test) instead of printing.
 */
const turnTrace = (bus: EventBusShape) =>
  Effect.gen(function* () {
    const pull = yield* Stream.toPull(yield* bus.subscribe(agentEvents))
    const trace: Array<string> = []
    const script: ReadonlyArray<readonly [typeof AgentEvent.Type, string | undefined]> = [
      [{ kind: 'StepStarted' }, 'step 1 started'],
      [{ kind: 'TextDelta', text: 'Hel' }, undefined],
      [{ kind: 'TextDelta', text: 'lo' }, undefined],
      [{ kind: 'ApprovalNeeded', text: 'shell' }, 'waiting for approval'],
      [{ kind: 'StepFinished' }, undefined],
      [{ kind: 'TurnFinished' }, 'turn finished'],
    ]
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a turn is sequential by definition
    for (const [event, status] of script) {
      yield* bus.publish(agentEvents, event)
      for (const delivery of yield* pull)
        trace.push(delivery._tag === 'Event' ? ['event', delivery.value.kind, delivery.value.text].filter(Boolean).join(' ') : 'lagged')
      if (status !== undefined) trace.push(`status ${status}`)
    }

    return trace
  })

describe('events-bus', () => {
  it.effect('in process: a subscriber sees what was published after it subscribed, in order, per topic', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess()
      yield* bus.publish(ticks, { n: 0 })
      const stream = yield* bus.subscribe(ticks)
      yield* Effect.forEach([1, 2, 3], n => bus.publish(ticks, { n }))
      yield* bus.publish(other, { n: 99 })
      assert.deepStrictEqual(values(yield* Stream.runCollect(Stream.take(stream, 3))), [1, 2, 3])
    }).pipe(Effect.scoped),
  )

  it.effect('a slow subscriber holds no queue: past the capacity it gets one Lagged, then the retained events', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess({ capacity: 4 })
      const slow = yield* bus.subscribe(ticks)
      yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], n => bus.publish(ticks, { n }), { discard: true })
      assert.deepStrictEqual(values(yield* Stream.runCollect(Stream.take(slow, 5))), ['lagged 1..6', 7, 8, 9, 10])
    }).pipe(Effect.scoped),
  )

  it.effect('a subscriber that keeps up never lags, however many events pass through', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess({ capacity: 2 })
      const stream = yield* bus.subscribe(ticks)
      const pull = yield* Stream.toPull(stream)
      const seen: Array<string | number> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- publish one, read one is the point
      for (let n = 1; n <= 20; n++) {
        yield* bus.publish(ticks, { n })
        seen.push(...values(yield* pull))
      }
      assert.deepStrictEqual(
        seen,
        Array.from({ length: 20 }, (_, index) => index + 1),
      )
    }).pipe(Effect.scoped),
  )

  it.live('a subscriber that is not pulling never keeps a waiting one from waking (multiplayer M76)', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess()
      // A drafts watcher busy with its own catch-up, and one waiting for the next edit, as two composers on one draft.
      yield* bus.subscribe(ticks)
      const waiting = yield* Stream.toPull(yield* bus.subscribe(ticks))
      yield* bus.publish(ticks, { n: 1 })
      assert.deepStrictEqual(values(yield* waiting), [1])
      const next = yield* Effect.forkChild(waiting)
      // The forked pull runs to its wait before the next publish.
      yield* Effect.yieldNow
      yield* Effect.yieldNow
      yield* bus.publish(ticks, { n: 2 })
      const woke = yield* Fiber.join(next).pipe(Effect.timeoutOption('1 second'))
      assert.deepStrictEqual(Option.map(woke, values), Option.some([2]), 'the waiting subscriber wakes on the second event')
    }).pipe(Effect.scoped),
  )

  it.live('over a shared transport, two buses see each other’s events and their own, in one order', () =>
    Effect.gen(function* () {
      const shared = yield* memoryTransport()
      const left = yield* EventBuses.overTransport({ transport: yield* shared.forBus })
      const right = yield* EventBuses.overTransport({ transport: yield* shared.forBus })
      const onLeft = yield* left.subscribe(ticks)
      const onRight = yield* right.subscribe(ticks)
      yield* left.publish(ticks, { n: 1 })
      yield* right.publish(ticks, { n: 2 })
      assert.deepStrictEqual(values(yield* Stream.runCollect(Stream.take(onLeft, 2))), [1, 2])
      assert.deepStrictEqual(values(yield* Stream.runCollect(Stream.take(onRight, 2))), [1, 2])
    }).pipe(Effect.scoped),
  )

  it.live('sqlite: two connections to one file see each other’s events through bus_events', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const busOn = (context: Context.Context<SqlClient.SqlClient>) =>
        Effect.map(Layer.build(Layer.provide(layerSqlite({ pollIntervalMs: 5 }), Layer.succeedContext(context))), built => Context.get(built, EventBus))
      const first = yield* busOn(yield* Layer.build(SqlitePlatform.node({ filename })))
      const second = yield* busOn(yield* Layer.build(SqlitePlatform.node({ filename })))
      assert.strictEqual(first.backend, 'sqlite')
      const onSecond = yield* second.subscribe(ticks)
      yield* first.publish(ticks, { n: 1 })
      yield* first.publish(ticks, { n: 2 })
      assert.deepStrictEqual(values(yield* Stream.runCollect(Stream.take(onSecond, 2))), [1, 2])
    }).pipe(Effect.scoped),
  )

  it.live('a scripted turn reaches local subscribers in the same order over sqlite as in process, without the follower', () =>
    Effect.gen(function* () {
      const inProcess = yield* turnTrace(yield* EventBuses.inProcess())
      const overSqlite = yield* turnTrace(yield* sqliteBus({ filename: yield* temporaryFile, follow: false }))
      assert.deepStrictEqual(overSqlite, inProcess)
      assert.deepStrictEqual(inProcess, [
        'event StepStarted',
        'status step 1 started',
        'event TextDelta Hel',
        'event TextDelta lo',
        'event ApprovalNeeded shell',
        'status waiting for approval',
        'event StepFinished',
        'event TurnFinished',
        'status turn finished',
      ])
    }).pipe(Effect.scoped),
  )

  it.live('sqlite: a local publish first ingests what another process appended before it, in offset order', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const writer = yield* sqliteBus({ filename, follow: false })
      const local = yield* sqliteBus({ filename, follow: false })
      const onLocal = yield* local.subscribe(ticks)
      yield* writer.publish(ticks, { n: 1 })
      yield* writer.publish(ticks, { n: 2 })
      yield* local.publish(ticks, { n: 3 })
      assert.deepStrictEqual(offsets(yield* Stream.runCollect(Stream.take(onLocal, 3))), [
        [1, 1],
        [2, 2],
        [3, 3],
      ])
    }).pipe(Effect.scoped),
  )

  it.live('sqlite: the follower delivers other processes’ rows and skips the ones this process already ingested', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const remote = yield* sqliteBus({ filename, follow: true })
      const local = yield* sqliteBus({ filename, follow: true })
      const onLocal = yield* local.subscribe(ticks)
      const onRemote = yield* remote.subscribe(ticks)
      yield* Effect.forEach([1, 2, 3], n => local.publish(ticks, { n }), { discard: true })
      yield* remote.publish(ticks, { n: 4 })
      yield* local.publish(ticks, { n: 5 })
      yield* remote.publish(ticks, { n: 6 })
      const expected = [1, 2, 3, 4, 5, 6].map(n => [n, n])
      assert.deepStrictEqual(offsets(yield* Stream.runCollect(Stream.takeUntil(onLocal, isLast(6)))), expected)
      assert.deepStrictEqual(offsets(yield* Stream.runCollect(Stream.takeUntil(onRemote, isLast(6)))), expected)
    }).pipe(Effect.scoped),
  )

  it.effect('sqlite retention keeps at most maxRows rows and none older than maxAgeMs', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const transport = yield* sqliteTransport({ retention: { maxRows: 5, maxAgeMs: 1_000 } })
      yield* Effect.forEach(
        Array.from({ length: 20 }, (_, n) => n),
        n => transport.append({ topic: 'test.ticks', payload: JSON.stringify({ n }) }),
        {
          discard: true,
        },
      )
      assert.strictEqual(yield* transport.prune, 15)
      const kept = yield* sql<{ readonly offset: number }>`SELECT offset FROM bus_events ORDER BY offset`
      assert.deepStrictEqual(
        kept.map(row => row.offset),
        [16, 17, 18, 19, 20],
      )
      yield* TestClock.adjust(1_001)
      yield* transport.append({ topic: 'test.ticks', payload: JSON.stringify({ n: 21 }) })
      assert.strictEqual(yield* transport.prune, 5)
      assert.deepStrictEqual(yield* transport.readAfter(0, 100), [{ offset: 21, topic: 'test.ticks', payload: '{"n":21}' }])
    }).pipe(Effect.provide(Layer.unwrap(Effect.map(temporaryFile, filename => SqlitePlatform.node({ filename }))))),
  )

  it.effect('sqlite: an idle follower asks for the newest offset instead of reading the table every 100 ms', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const reads: Array<number> = []
      const transport = yield* sqliteTransport().pipe(Effect.provide(yield* Layer.build(SqlitePlatform.node({ filename }))))
      const counted: BusTransport = {
        ...transport,
        readAfter: (offset, limit) =>
          Effect.tap(transport.readAfter(offset, limit), () =>
            Effect.sync(() => {
              reads.push(offset)
            }),
          ),
      }
      yield* EventBuses.overTransport({ transport: counted })
      // Ten quiet seconds: the follower's first read, then nothing. Reading on every 100 ms tick made 100 reads here.
      yield* Effect.yieldNow
      yield* TestClock.adjust(10_000)
      yield* Effect.yieldNow
      assert.isAtMost(reads.length, 2)
    }).pipe(Effect.scoped),
  )

  it.effect('sqlite: the poll path still reads every pollIntervalMs, so the old behaviour stays switchable', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const reads: Array<number> = []
      const transport = yield* sqliteTransport({ notification: 'poll', pollIntervalMs: 100 }).pipe(
        Effect.provide(yield* Layer.build(SqlitePlatform.node({ filename }))),
      )
      const counted: BusTransport = {
        ...transport,
        readAfter: (offset, limit) =>
          Effect.tap(transport.readAfter(offset, limit), () =>
            Effect.sync(() => {
              reads.push(offset)
            }),
          ),
      }
      yield* EventBuses.overTransport({ transport: counted })
      yield* Effect.yieldNow
      const before = reads.length
      yield* TestClock.adjust(1_000)
      yield* Effect.yieldNow
      assert.strictEqual(reads.length - before, 10)
    }).pipe(Effect.scoped),
  )

  it.live('sqlite: a follower parked in its wait delivers the next append, in order', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const writer = yield* sqliteBus({ filename, follow: false })
      const reader = yield* sqliteBus({ filename, follow: true })
      const pull = yield* Stream.toPull(yield* reader.subscribe(ticks))
      const until = (wanted: ReadonlyArray<number>) =>
        Effect.gen(function* () {
          const seen: Array<number | string> = []
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads in order until the follower caught up
          while (seen.length < wanted.length) seen.push(...values(yield* pull))

          return seen
        })
      yield* writer.publish(ticks, { n: 1 })
      yield* writer.publish(ticks, { n: 2 })
      // Held after two records, the follower is back in its wait: what a probe does next is what this pins.
      assert.deepStrictEqual(yield* until([1, 2]), [1, 2])
      yield* writer.publish(ticks, { n: 3 })
      assert.deepStrictEqual(yield* until([3]), [3])
    }).pipe(Effect.scoped),
  )

  it.live('sqlite: a bounded batch read delivers a backlog in order, every read carrying the batch size', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const writer = yield* sqliteBus({ filename, follow: false })
      const limits: Array<number> = []
      const transport = yield* sqliteTransport().pipe(Effect.provide(yield* Layer.build(SqlitePlatform.node({ filename }))))
      const counted: BusTransport = {
        ...transport,
        readAfter: (offset, limit) =>
          Effect.tap(transport.readAfter(offset, limit), () =>
            Effect.sync(() => {
              limits.push(limit)
            }),
          ),
      }
      const reader = yield* EventBuses.overTransport({ transport: counted, batchSize: 2 })
      const onReader = yield* reader.subscribe(ticks)
      yield* Effect.forEach([1, 2, 3, 4, 5], n => writer.publish(ticks, { n }), { discard: true })
      assert.deepStrictEqual(values(yield* Stream.runCollect(Stream.take(onReader, 5))), [1, 2, 3, 4, 5])
      // Five records at two a read: the follower never asks for more than the configured batch.
      assert.isAtLeast(limits.length, 3)
      assert.isTrue(limits.every(limit => limit === 2))
    }).pipe(Effect.scoped),
  )

  it.effect('in process: a subscriber that starts after an offset gets every event after it, then live', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess()
      yield* Effect.forEach([1, 2, 3, 4, 5, 6], n => bus.publish(ticks, { n }), { discard: true })
      const resumed = yield* bus.subscribe(ticks, { after: 3 })
      yield* Effect.forEach([7, 8], n => bus.publish(ticks, { n }), { discard: true })
      assert.deepStrictEqual(offsets(yield* Stream.runCollect(Stream.take(resumed, 5))), [
        [4, 4],
        [5, 5],
        [6, 6],
        [7, 7],
        [8, 8],
      ])
    }).pipe(Effect.scoped),
  )

  it.effect('in process: a resume offset the topic dropped arrives as one Lagged, then the retained events', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess({ capacity: 2 })
      yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7], n => bus.publish(ticks, { n }), { discard: true })
      const resumed = yield* bus.subscribe(ticks, { after: 1 })
      assert.deepStrictEqual(values(yield* Stream.runCollect(Stream.take(resumed, 3))), ['lagged 2..5', 6, 7])
    }).pipe(Effect.scoped),
  )

  it.live('sqlite: a subscription after an offset replays records another process appended before it subscribed', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const writer = yield* sqliteBus({ filename, follow: false })
      yield* writer.publish(ticks, { n: 1 })
      yield* writer.publish(ticks, { n: 2 })
      yield* writer.publish(other, { n: 99 })
      // A second process: it starts at the transport head, so only a resume cursor reaches the earlier rows.
      const reader = yield* sqliteBus({ filename, follow: true })
      const resumed = yield* reader.subscribe(ticks, { after: 0 })
      yield* writer.publish(ticks, { n: 3 })
      assert.deepStrictEqual(offsets(yield* Stream.runCollect(Stream.takeUntil(resumed, isLast(3)))), [
        [1, 1],
        [2, 2],
        // The `test.other` record took offset 3: offsets are shared by every topic on one home, so the resume cursor
        // names a position in the transport, not a count of this topic's events.
        [4, 3],
      ])
    }).pipe(Effect.scoped),
  )

  it.live('sqlite: a resume cursor the transport pruned arrives as one Lagged before the retained records', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryFile
      const writer = yield* sqliteBus({ filename, follow: false })
      yield* Effect.forEach([1, 2, 3, 4, 5], n => writer.publish(ticks, { n }), { discard: true })
      // Retention keeps the last two rows, so offsets 1..3 are gone for anyone resuming from 0.
      const transport = yield* sqliteTransport({ retention: { maxRows: 2 } }).pipe(Effect.provide(yield* Layer.build(SqlitePlatform.node({ filename }))))
      assert.strictEqual(yield* transport.prune, 3)
      const reader = yield* sqliteBus({ filename, follow: true })
      const resumed = yield* reader.subscribe(ticks, { after: 0 })
      const deliveries = yield* Stream.runCollect(Stream.take(resumed, 3))
      assert.deepStrictEqual(values(deliveries), ['lagged 1..3', 4, 5])
    }).pipe(Effect.scoped),
  )
})
