import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Socket } from 'effect/socket'
import { Deferred, Effect, Fiber, Layer, Option, PubSub, Queue, Ref, Schema, Stream } from 'effect'
import { type ConnectOptions, connect, ReadsLetGo, type StreamOptions } from '../src/client.ts'
import { type Authenticated, type Exposure, layerStaticTokens, serve } from '../src/index.ts'

class Refused extends Schema.TaggedError<Refused>()('Refused', { key: Schema.String }) {}

const read = defineOperation({
  id: 'coalesce.read',
  kind: 'query',
  input: Schema.Struct({ key: Schema.String, cursor: Schema.optionalKey(Schema.Number) }),
  output: Schema.String,
  error: Refused,
})
const write = defineOperation({ id: 'coalesce.write', kind: 'mutation', input: Schema.Struct({ key: Schema.String }), output: Schema.String })
const writeElsewhere = defineOperation({
  id: 'coalesce.writeElsewhere',
  kind: 'mutation',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.String,
  invalidates: ['other.*'],
})
const writeRead = defineOperation({
  id: 'coalesce.writeRead',
  kind: 'mutation',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.String,
  invalidates: ['coalesce.*'],
})
const feed = defineOperation({ id: 'coalesce.feed', kind: 'subscription', input: Schema.Struct({ key: Schema.String }), output: Schema.Number })
/** A change feed with no snapshot (`agent.events`): nothing is sent until something happens. */
const events = defineOperation({ id: 'coalesce.events', kind: 'subscription', input: Schema.Struct({ key: Schema.String }), output: Schema.Number })
/** A change feed read by position (`agent.events` with `after`): what it holds after the position, then what happens. */
const log = defineOperation({
  id: 'coalesce.log',
  kind: 'subscription',
  input: Schema.Struct({ key: Schema.String, after: Schema.optionalKey(Schema.Number) }),
  output: Schema.Number,
  resume: { cursor: String, from: (input, cursor) => ({ ...input, after: Number(cursor) }) },
})

/** An operation of a plugin the server gets later. */
const added = defineOperation({ id: 'coalesce.added', kind: 'query', input: Schema.Struct({ key: Schema.String }), output: Schema.String })
const addedFeed = defineOperation({ id: 'coalesce.addedFeed', kind: 'subscription', input: Schema.Struct({ key: Schema.String }), output: Schema.String })

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const owner: Authenticated = { participant: { id: 'owner', kind: 'human' }, scope: {}, owner: true }
const tokens = new Map([
  ['alice-token', alice],
  ['owner-token', owner],
])
const exposed: Exposure = [
  'coalesce.read',
  'coalesce.write',
  'coalesce.writeElsewhere',
  'coalesce.writeRead',
  'coalesce.feed',
  'coalesce.events',
  'coalesce.log',
  'coalesce.added',
  'coalesce.addedFeed',
]

/** Counts every run the server makes; reads wait on `release` so the test decides when they answer. */
const startWith = (connectOptions: Partial<ConnectOptions>) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0)
    const writes = yield* Ref.make(0)
    const feeds = yield* Ref.make(0)
    const readStarted = yield* Queue.unbounded<string>()
    const readCancelled = yield* Queue.unbounded<string>()
    const feedStarted = yield* Queue.unbounded<string>()
    const feedEnded = yield* Queue.unbounded<string>()
    const release = yield* Deferred.make<void>()
    /** The first read of `late` answers only then, with what it read before the test's write. */
    const firstLate = yield* Deferred.make<void>()
    const bus = yield* PubSub.unbounded<number>()
    /** What `coalesce.log` holds: entry n is the number n. */
    const held = yield* Ref.make(0)
    const plugin = definePlugin({
      id: 'coalesce',
      version: '1.0.0',
      operations: [read, write, writeElsewhere, writeRead, feed, events, log],
      setup: Effect.succeed([
        contribute(read).impl({
          name: 'impl',
          run: input =>
            Ref.updateAndGet(reads, count => count + 1).pipe(
              Effect.tap(() => Queue.offer(readStarted, input.key)),
              Effect.tap(() => Deferred.await(release)),
              Effect.onInterrupt(() => Queue.offer(readCancelled, input.key)),
              Effect.flatMap(count => {
                if (input.key === 'late' && count === 1) return Effect.as(Deferred.await(firstLate), 'value before the write')
                return input.key === 'refused' ? Effect.fail(new Refused({ key: input.key })) : Effect.succeed(`value of ${input.key}`)
              }),
            ),
        }),
        contribute(write).impl({
          name: 'impl',
          run: input =>
            Effect.as(
              Ref.update(writes, count => count + 1),
              `wrote ${input.key}`,
            ),
        }),
        ...[writeElsewhere, writeRead].map(operation =>
          contribute(operation).impl({
            name: 'impl',
            run: input =>
              Effect.as(
                Ref.update(writes, count => count + 1),
                `wrote ${input.key}`,
              ),
          }),
        ),
        contribute(feed).impl({
          name: 'impl',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                const live = yield* PubSub.subscribe(bus)
                yield* Ref.update(feeds, count => count + 1)
                yield* Queue.offer(feedStarted, input.key)

                // A snapshot first, then live deltas: a late subscriber that missed the snapshot would show nothing.
                return Stream.concat(Stream.make(0), Stream.fromSubscription(live))
              }),
            ).pipe(Stream.ensuring(Queue.offer(feedEnded, input.key))),
        }),
        contribute(events).impl({
          name: 'impl',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                const live = yield* PubSub.subscribe(bus)
                yield* Ref.update(feeds, count => count + 1)
                yield* Queue.offer(feedStarted, input.key)

                return Stream.fromSubscription(live)
              }),
            ).pipe(Stream.ensuring(Queue.offer(feedEnded, input.key))),
        }),
        contribute(log).impl({
          name: 'impl',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                const live = yield* PubSub.subscribe(bus)
                const head = yield* Ref.get(held)
                const after = input.after ?? head
                yield* Ref.update(feeds, count => count + 1)
                yield* Queue.offer(feedStarted, input.key)

                return Stream.concat(
                  Stream.fromIterable(Array.from({ length: head - after }, (_, index) => after + index + 1)),
                  Stream.fromSubscription(live).pipe(Stream.filter(entry => entry > head)),
                )
              }),
            ).pipe(Stream.ensuring(Queue.offer(feedEnded, input.key))),
        }),
      ]),
    })
    const kernel = yield* makeKernel([plugin])
    const server = yield* serve({ expose: exposed, port: 0 }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(tokens)))
    const client = yield* connect(server.wsUrl, { token: 'alice-token', ...connectOptions })

    return { client, kernel, plugin, reads, writes, feeds, readStarted, readCancelled, feedStarted, feedEnded, release, firstLate, bus, held }
  })

const start = startWith({})

describe('the client merges identical calls in flight', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(it => {
    it.effect('two identical queries in flight run once on the server and both get the answer', () =>
      Effect.gen(function* () {
        const t = yield* start
        const both = yield* Effect.forkScoped(
          Effect.all([t.client.invoke(read, { key: 'a' }), t.client.invoke(read, { key: 'a' })], { concurrency: 'unbounded' }),
        )
        yield* Queue.take(t.readStarted)
        yield* Deferred.succeed(t.release, undefined)
        assert.deepStrictEqual(yield* Fiber.join(both), ['value of a', 'value of a'])
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'one Invoke reached the server')
        assert.strictEqual(yield* t.client.invoke(read, { key: 'a' }), 'value of a')
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'a call after the answer is a new call')
      }),
    )

    it.effect('a different input is a different call, and a failure reaches every caller', () =>
      Effect.gen(function* () {
        const t = yield* start
        const outcome = (key: string) =>
          t.client.invoke(read, { key }).pipe(Effect.match({ onFailure: failure => `failed: ${failure._tag}`, onSuccess: value => value }))
        const calls = Effect.all([outcome('refused'), outcome('refused'), outcome('b')], { concurrency: 'unbounded' })
        const all = yield* Effect.forkScoped(calls)
        yield* Queue.take(t.readStarted)
        yield* Queue.take(t.readStarted)
        yield* Deferred.succeed(t.release, undefined)
        assert.deepStrictEqual(yield* Fiber.join(all), ['failed: Refused', 'failed: Refused', 'value of b'])
        assert.strictEqual(yield* Ref.get(t.reads), 2)
      }),
    )

    it.effect('mutations are never merged, and a read started before a write is not joined after it', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Effect.all([t.client.invoke(write, { key: 'w' }), t.client.invoke(write, { key: 'w' })], { concurrency: 'unbounded' })
        assert.strictEqual(yield* Ref.get(t.writes), 2)
        const before = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* Queue.take(t.readStarted)
        yield* t.client.invoke(write, { key: 'a' })
        const after = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* Queue.take(t.readStarted)
        yield* Deferred.succeed(t.release, undefined)
        yield* Fiber.join(before)
        yield* Fiber.join(after)
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'the read after the write went to the server')
      }),
    )

    it.effect('ten readers that order the same input differently share one request', () =>
      Effect.gen(function* () {
        const t = yield* start
        const inputs: ReadonlyArray<Schema.Json> = Array.from({ length: 10 }, (_, index) =>
          index % 2 === 0 ? { key: 'a', page: { size: 50, after: null } } : { page: { after: null, size: 50 }, key: 'a' },
        )
        const ten = yield* Effect.forkScoped(
          Effect.all(
            inputs.map(input => t.client.invokeById('coalesce.read', input, { readOnly: true })),
            { concurrency: 'unbounded' },
          ),
        )
        yield* Queue.take(t.readStarted)
        yield* Deferred.succeed(t.release, undefined)
        yield* Fiber.join(ten)
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'one Invoke reached the server')
      }),
    )

    it.effect('a write that names what it invalidates keeps every other read in flight and ends the matching ones', () =>
      Effect.gen(function* () {
        const t = yield* start
        const first = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* Queue.take(t.readStarted)
        yield* t.client.invoke(writeElsewhere, { key: 'x' })
        const joined = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* t.client.invokeById('coalesce.write', { key: 'y' }, { invalidates: ['other.thing'] })
        const joinedById = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* t.client.invoke(writeRead, { key: 'a' })
        const fresh = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* Queue.take(t.readStarted)
        yield* Deferred.succeed(t.release, undefined)
        yield* Effect.forEach([first, joined, joinedById, fresh], Fiber.join)
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'only the write naming coalesce.* sent the next read to the server')
      }),
    )

    it.effect('an optimistic write shows at once in every view of the read, and a failure takes it back in each', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true, remember: true })
        const watch = t.client.watch
        const optimistic = t.client.optimistic
        assert.isDefined(watch)
        assert.isDefined(optimistic)
        const views = yield* Effect.forEach([1, 2], () =>
          Effect.gen(function* () {
            const seen = yield* Queue.unbounded<Schema.Json | undefined>()
            yield* Effect.forkScoped(Stream.runForEach(watch('coalesce.read', { key: 'a' }), value => Queue.offer(seen, value)))
            assert.strictEqual(yield* Queue.take(seen), 'value of a')

            return seen
          }),
        )
        const gate = yield* Deferred.make<void>()
        const writing = yield* Effect.forkScoped(
          optimistic({
            patches: [{ operation: 'coalesce.read', input: { key: 'a' }, update: () => 'answered' }],
            write: Deferred.await(gate).pipe(Effect.andThen(Effect.fail('refused'))),
          }).pipe(Effect.flip),
        )
        for (const seen of views) assert.strictEqual(yield* Queue.take(seen), 'answered', 'the guess shows before the server answers')
        yield* Deferred.succeed(gate, undefined)
        assert.strictEqual(yield* Fiber.join(writing), 'refused')
        for (const seen of views) assert.strictEqual(yield* Queue.take(seen), 'value of a', 'the failure rolls the guess back')
      }),
    )

    it.effect('an answer that arrives during an optimistic write is drawn under the guess, and the next answer after it succeeds replaces it', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        const remember = t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true, remember: true })
        yield* remember
        const watch = t.client.watch
        const optimistic = t.client.optimistic
        assert.isDefined(watch)
        assert.isDefined(optimistic)
        const seen = yield* Queue.unbounded<Schema.Json | undefined>()
        yield* Effect.forkScoped(Stream.runForEach(watch('coalesce.read', { key: 'a' }), value => Queue.offer(seen, value)))
        assert.strictEqual(yield* Queue.take(seen), 'value of a')
        const gate = yield* Deferred.make<void>()
        const writing = yield* Effect.forkScoped(
          optimistic({
            patches: [{ operation: 'coalesce.read', input: { key: 'a' }, update: answer => `${String(answer)}, answered` }],
            write: Deferred.await(gate).pipe(Effect.andThen(t.client.invoke(write, { key: 'a' }))),
          }),
        )
        assert.strictEqual(yield* Queue.take(seen), 'value of a, answered')
        yield* remember
        assert.strictEqual(yield* Queue.take(seen), 'value of a, answered', 'a read answered mid-write keeps the guess on top')
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(writing)
        yield* remember
        assert.strictEqual(yield* Queue.take(seen), 'value of a', 'the first answer after the write is the truth')
      }),
    )

    it.effect('an answer to a read sent before the write settled keeps the guess; the next read asks the server again', () =>
      Effect.gen(function* () {
        const t = yield* start
        const watch = t.client.watch
        const optimistic = t.client.optimistic
        assert.isDefined(watch)
        assert.isDefined(optimistic)
        const early = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* Queue.take(t.readStarted)
        yield* optimistic({ patches: [{ operation: 'coalesce.read', input: { key: 'a' }, update: () => 'answered' }], write: Effect.void })
        const late = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* Queue.take(t.readStarted)
        const seen = yield* Queue.unbounded<Schema.Json | undefined>()
        yield* Effect.forkScoped(Stream.runForEach(watch('coalesce.read', { key: 'a' }), value => Queue.offer(seen, value)))
        assert.strictEqual(yield* Queue.take(seen), 'answered')
        yield* Deferred.succeed(t.release, undefined)
        yield* Fiber.join(early)
        yield* Fiber.join(late)
        assert.deepStrictEqual([yield* Queue.take(seen), yield* Queue.take(seen)], ['answered', 'value of a'], 'the early answer may not hold the write')
      }),
    )

    it.effect('twenty identical calls by id that the caller marks read-only make one server call; unmarked ones are not merged', () =>
      Effect.gen(function* () {
        const t = yield* start
        const twenty = yield* Effect.forkScoped(
          Effect.all(
            Array.from({ length: 20 }, () => t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true })),
            { concurrency: 'unbounded' },
          ),
        )
        yield* Queue.take(t.readStarted)
        yield* Deferred.succeed(t.release, undefined)
        const answers = yield* Fiber.join(twenty)
        assert.deepStrictEqual(new Set(answers), new Set(['value of a']))
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'one Invoke reached the server')

        yield* Effect.all([t.client.invokeById('coalesce.read', { key: 'a' }), t.client.invokeById('coalesce.read', { key: 'a' })], {
          concurrency: 'unbounded',
        })
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'a call by id the caller did not mark may write, so it runs on its own')
      }),
    )

    it.effect('a caller that gives up does not cancel the call another caller still waits on', () =>
      Effect.gen(function* () {
        const t = yield* start
        const first = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        const second = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* Queue.take(t.readStarted)
        yield* Fiber.interrupt(first)
        yield* Deferred.succeed(t.release, undefined)
        assert.strictEqual(yield* Fiber.join(second), 'value of a')
        assert.strictEqual(yield* Ref.get(t.reads), 1)
      }),
    )

    // A view drawn again cancels its read and asks the same at once (live capture 2026-12-20: 96 of 128 threads.get).
    it.effect('a read its only caller gave up is joined by the same read asked right after: one server call', () =>
      Effect.gen(function* () {
        const t = yield* start
        const first = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        yield* Queue.take(t.readStarted)
        yield* Fiber.interrupt(first)
        // Started at once: a fork that waits its turn can ask after the answer came, and then there is nothing to join.
        const again = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }), { startImmediately: true })
        yield* Deferred.succeed(t.release, undefined)
        assert.strictEqual(yield* Fiber.join(again), 'value of a')
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'the read asked again joined the one still in flight')
      }),
    )

    // A phone page draws its status bar twice at the start, beside a write (`accounts.refresh`): the AI accounts panel found nothing to draw.
    it.effect('a read its only caller gave up after a write still leaves its answer for the next view, as one that may be old', () =>
      Effect.gen(function* () {
        const t = yield* start
        const view = yield* Effect.forkChild(t.client.invoke(read, { key: 'page' }))
        yield* Queue.take(t.readStarted)
        yield* t.client.invoke(write, { key: 'other' })
        yield* Fiber.interrupt(view)
        yield* Deferred.succeed(t.release, undefined)
        const watch = t.client.watch
        assert.isDefined(watch)
        const answered = watch('coalesce.read', { key: 'page' }).pipe(
          Stream.filter(answer => answer !== undefined),
          Stream.runHead,
        )
        yield* Effect.raceFirst(answered, Queue.take(t.readCancelled))
        assert.strictEqual(t.client.remembered?.('coalesce.read', { key: 'page' }), 'value of page')
        assert.strictEqual(yield* Queue.size(t.readCancelled), 0, 'no Cancel reached the server')
        yield* t.client.invoke(read, { key: 'page' }, { maxAge: 60_000 })
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'it was asked before the write, so the next view asks again')
      }),
    )

    it.effect('an answer asked before a write never replaces the one asked after it, however late it comes', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        const view = yield* Effect.forkChild(t.client.invoke(read, { key: 'late' }))
        yield* Queue.take(t.readStarted)
        yield* t.client.invoke(write, { key: 'late' })
        yield* t.client.invoke(read, { key: 'late' })
        assert.strictEqual(t.client.remembered?.('coalesce.read', { key: 'late' }), 'value of late')
        yield* Deferred.succeed(t.firstLate, undefined)
        assert.strictEqual(yield* Fiber.join(view), 'value before the write')
        assert.strictEqual(t.client.remembered?.('coalesce.read', { key: 'late' }), 'value of late')
      }),
    )

    it.effect('a read that lets go ends on the server as soon as its only caller gives up', () =>
      Effect.gen(function* () {
        const t = yield* start
        const other = yield* Effect.forkScoped(t.client.invoke(read, { key: 'other' }))
        yield* Queue.take(t.readStarted)
        const page = yield* Effect.forkScoped(t.client.invoke(read, { key: 'page' }, { keep: true, letGo: true }))
        yield* Queue.take(t.readStarted)
        yield* Fiber.interrupt(other)
        yield* Fiber.interrupt(page)
        assert.strictEqual(yield* Queue.take(t.readCancelled), 'page', 'the read given up before it still waits to be asked again')
      }),
    )

    // 2026-12-31: a Retry right after `LiveRead` gave up joined the lost read, which lingered 2 s, and waited for nothing.
    it.effect('a read made where reads let go ends on the server as soon as its only caller gives up, with no option of its own', () =>
      Effect.gen(function* () {
        const t = yield* start
        const other = yield* Effect.forkScoped(t.client.invoke(read, { key: 'other' }))
        yield* Queue.take(t.readStarted)
        const retried = yield* Effect.forkScoped(t.client.invoke(read, { key: 'retried' }).pipe(Effect.provideService(ReadsLetGo, true)))
        yield* Queue.take(t.readStarted)
        yield* Fiber.interrupt(other)
        yield* Fiber.interrupt(retried)
        assert.strictEqual(yield* Queue.take(t.readCancelled), 'retried', 'the plain read given up before it still lingers')
      }),
    )

    it.effect('a late subscriber to a change feed gets no earlier event: it opens its own stream', () =>
      Effect.gen(function* () {
        const t = yield* start
        const early = yield* Queue.unbounded<number>()
        const late = yield* Queue.unbounded<number>()
        yield* Effect.forkScoped(Stream.runForEach(t.client.stream(feed, { key: 'f' }), value => Queue.offer(early, value)))
        yield* Queue.take(t.feedStarted)
        assert.strictEqual(yield* Queue.take(early), 0)
        yield* PubSub.publish(t.bus, 1)
        assert.strictEqual(yield* Queue.take(early), 1)
        yield* Effect.forkScoped(Stream.runForEach(t.client.stream(feed, { key: 'f' }), value => Queue.offer(late, value)))
        yield* Queue.take(t.feedStarted)
        assert.strictEqual(yield* Ref.get(t.feeds), 2, 'the late subscriber has its own server stream')
        assert.strictEqual(yield* Queue.take(late), 0, 'what the server sends it, not what the first stream sent')
        yield* PubSub.publish(t.bus, 2)
        assert.deepStrictEqual([yield* Queue.take(early), yield* Queue.take(late)], [2, 2], 'event 1 is never replayed to it')
      }),
    )

    // 2026-12-25: a page left alone for a minute opened `inbox.changes` 39 times, once per thread row drawn again.
    it.effect('readers that ask from now on share the open stream however late they come, a plain reader’s too', () =>
      Effect.gen(function* () {
        const t = yield* start
        const reading = (options?: StreamOptions) =>
          Effect.gen(function* () {
            const seen = yield* Queue.unbounded<number>()
            const fiber = yield* Effect.forkScoped(Stream.runForEach(t.client.stream(events, { key: 'e' }, options), value => Queue.offer(seen, value)))

            return { seen, fiber }
          })
        // A signal says nothing when it opens: it is sent until the reader has heard one, and every reader hears the last.
        const next = yield* Ref.make(0)
        const publish = Ref.updateAndGet(next, value => value + 1).pipe(Effect.tap(value => PubSub.publish(t.bus, value)))
        const heard = (seen: Queue.Queue<number>) => Effect.raceFirst(Queue.take(seen), Effect.forever(Effect.andThen(publish, Effect.yieldNow)))

        const plain = yield* reading()
        yield* heard(plain.seen)
        const badges = yield* Effect.all([reading({ follow: { late: true } }), reading({ follow: { late: true } })])
        yield* Effect.forEach(badges, badge => heard(badge.seen), { discard: true })
        assert.strictEqual(yield* Ref.get(t.feeds), 1, 'one Stream reached the server')

        // The reader that opened the request leaves: the others read on, and the last to leave ends it.
        yield* Fiber.interrupt(plain.fiber)
        const last = yield* publish
        const until = (seen: Queue.Queue<number>) => Queue.take(seen).pipe(Effect.repeat({ until: value => value === last }))
        for (const badge of badges) assert.strictEqual(yield* until(badge.seen), last)
        assert.strictEqual(yield* Queue.size(t.feedEnded), 0, 'no Cancel reached the server')
        for (const badge of badges) yield* Fiber.interrupt(badge.fiber)
        assert.strictEqual(yield* Queue.take(t.feedEnded), 'e')
      }),
    )

    it.effect('with replay, identical streams share one subscription; a late subscriber gets what it missed; the last to leave cancels it', () =>
      Effect.gen(function* () {
        const t = yield* start
        const early = yield* Queue.unbounded<number>()
        const late = yield* Queue.unbounded<number>()
        const earlyFiber = yield* Effect.forkScoped(
          Stream.runForEach(t.client.stream(feed, { key: 'f' }, { replay: true }), value => Queue.offer(early, value)),
        )
        yield* Queue.take(t.feedStarted)
        assert.strictEqual(yield* Queue.take(early), 0, 'the snapshot')
        yield* PubSub.publish(t.bus, 1)
        assert.strictEqual(yield* Queue.take(early), 1)
        const lateFiber = yield* Effect.forkScoped(Stream.runForEach(t.client.stream(feed, { key: 'f' }, { replay: true }), value => Queue.offer(late, value)))
        assert.deepStrictEqual([yield* Queue.take(late), yield* Queue.take(late)], [0, 1], 'the late subscriber starts from the snapshot')
        yield* PubSub.publish(t.bus, 2)
        assert.deepStrictEqual([yield* Queue.take(early), yield* Queue.take(late)], [2, 2])
        assert.strictEqual(yield* Ref.get(t.feeds), 1, 'one Stream reached the server')

        const other = yield* Effect.forkScoped(Stream.runDrain(t.client.stream(feed, { key: 'g' }, { replay: true })))
        assert.strictEqual(yield* Queue.take(t.feedStarted), 'g', 'a different input is its own stream')
        yield* Fiber.interrupt(other)
        assert.strictEqual(yield* Queue.take(t.feedEnded), 'g')

        yield* Fiber.interrupt(earlyFiber)
        yield* PubSub.publish(t.bus, 3)
        assert.strictEqual(yield* Queue.take(late), 3, 'the remaining subscriber keeps the stream')
        yield* Fiber.interrupt(lateFiber)
        assert.strictEqual(yield* Queue.take(t.feedEnded), 'f', 'the last subscriber leaving cancels it on the server')

        const again = yield* Effect.forkScoped(Stream.runDrain(t.client.stream(feed, { key: 'f' }, { replay: true })))
        yield* Queue.take(t.feedStarted)
        assert.strictEqual(yield* Ref.get(t.feeds), 3, 'a stream opened after the last one left is a new subscription')
        yield* Fiber.interrupt(again)
      }),
    )

    it.effect('a snapshot feed (replay latest) hands a late subscriber its last element only, however many it sent', () =>
      Effect.gen(function* () {
        const t = yield* start
        const early = yield* Queue.unbounded<number>()
        const late = yield* Queue.unbounded<number>()
        yield* Effect.forkScoped(Stream.runForEach(t.client.stream(feed, { key: 'f' }, { replay: 'latest' }), value => Queue.offer(early, value)))
        yield* Queue.take(t.feedStarted)
        assert.strictEqual(yield* Queue.take(early), 0)
        // Past the 128 elements a full replay keeps, a late subscriber still joins the one stream.
        for (let value = 1; value <= 200; value++) {
          yield* PubSub.publish(t.bus, value)
          assert.strictEqual(yield* Queue.take(early), value)
        }
        yield* Effect.forkScoped(Stream.runForEach(t.client.stream(feed, { key: 'f' }, { replay: 'latest' }), value => Queue.offer(late, value)))
        assert.strictEqual(yield* Queue.take(late), 200, 'the last snapshot, not the whole history')
        yield* PubSub.publish(t.bus, 201)
        assert.deepStrictEqual([yield* Queue.take(early), yield* Queue.take(late)], [201, 201])
        assert.strictEqual(yield* Ref.get(t.feeds), 1, 'one Stream reached the server')
      }),
    )

    it.effect('a lingering stream is read on by its view mounted again: no Cancel, one subscription, nothing lost in between', () =>
      Effect.gen(function* () {
        const t = yield* start
        const linger = { key: 'panel-1', duration: '1 minute' } as const
        assert.deepStrictEqual(yield* Stream.runCollect(t.client.stream(feed, { key: 'f' }, { linger }).pipe(Stream.take(1))), [0], 'the snapshot')
        yield* Queue.take(t.feedStarted)
        yield* PubSub.publish(t.bus, 1)
        yield* PubSub.publish(t.bus, 2)
        assert.deepStrictEqual(
          yield* Stream.runCollect(t.client.stream(feed, { key: 'f' }, { linger }).pipe(Stream.take(2))),
          [1, 2],
          'the view mounted again reads on from where the last one stopped',
        )
        assert.strictEqual(yield* Ref.get(t.feeds), 1, 'one Stream reached the server')
        assert.strictEqual(yield* Queue.size(t.feedEnded), 0, 'no Cancel reached the server')

        const other = yield* Effect.forkScoped(Stream.runDrain(t.client.stream(feed, { key: 'f' }, { linger: { key: 'panel-2', duration: '1 minute' } })))
        yield* Queue.take(t.feedStarted)
        assert.strictEqual(yield* Ref.get(t.feeds), 2, 'another panel never reads this panel’s stream')
        yield* Fiber.interrupt(other)
      }),
    )

    // A thread tab's view lingers on `agent.events` while the tab's context column reads it plainly: one request, not two.
    it.effect('a lingering view and a plain reader share one request; the view mounted again still reads what it missed', () =>
      Effect.gen(function* () {
        const t = yield* start
        const linger = { key: 'panel-1', duration: '1 minute' } as const
        const view = yield* Queue.unbounded<number>()
        const column = yield* Queue.unbounded<number>()
        const mounted = yield* Effect.forkScoped(Stream.runForEach(t.client.stream(events, { key: 'e' }, { linger }), value => Queue.offer(view, value)))
        assert.strictEqual(yield* Queue.take(t.feedStarted), 'e')
        yield* Effect.forkScoped(Stream.runForEach(t.client.stream(events, { key: 'e' }), value => Queue.offer(column, value)))
        // The column reads once its subscription is live, whichever request carries it.
        yield* Effect.raceFirst(Queue.take(column), Effect.forever(PubSub.publish(t.bus, 1).pipe(Effect.andThen(Effect.yieldNow))))
        assert.strictEqual(yield* Ref.get(t.feeds), 1, 'the plain reader joined the lingering request')

        // The 1s still on the wire arrive too: each reader reads up to the 2 sent while the view is away.
        const takeUntil = (queue: Queue.Queue<number>, wanted: number) => Queue.take(queue).pipe(Effect.repeat({ until: value => value === wanted }))
        yield* Fiber.interrupt(mounted)
        yield* PubSub.publish(t.bus, 2)
        assert.strictEqual(yield* takeUntil(column, 2), 2, 'the column reads on while the view is away')
        const again = yield* Queue.unbounded<number>()
        yield* Effect.forkScoped(Stream.runForEach(t.client.stream(events, { key: 'e' }, { linger }), value => Queue.offer(again, value)))
        assert.strictEqual(yield* takeUntil(again, 2), 2, 'the view mounted again gets what arrived while it was away')
        assert.strictEqual(yield* Ref.get(t.feeds), 1, 'one Stream reached the server')
        assert.strictEqual(yield* Queue.size(t.feedEnded), 0, 'no Cancel reached the server')
      }),
    )

    /** Appends the next entries of `coalesce.log`, up to `last`. */
    const append = (t: Effect.Success<typeof start>, last: number) =>
      Effect.gen(function* () {
        const from = yield* Ref.get(t.held)
        yield* Ref.set(t.held, last)
        for (let entry = from + 1; entry <= last; entry++) yield* PubSub.publish(t.bus, entry)
      })
    const reader = (t: Effect.Success<typeof start>, options: StreamOptions) =>
      Effect.gen(function* () {
        const seen = yield* Queue.unbounded<number>()
        const fiber = yield* Effect.forkScoped(Stream.runForEach(t.client.stream(log, { key: 'l' }, options), value => Queue.offer(seen, value)))

        return { seen, fiber }
      })
    const linger = { key: 'panel-1', duration: '1 minute' } as const

    // A new thread's page reads `agent.events` from its turn's offset; the chips beside it follow the same request.
    it.effect('readers of one log from one position share a request, however late, and none misses an entry', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* append(t, 7)
        const page = yield* reader(t, { linger, follow: { after: '5' } })
        assert.deepStrictEqual(yield* Queue.takeN(page.seen, 2), [6, 7], 'what the log held after the position')
        const chip = yield* reader(t, { follow: { after: '5' } })
        assert.deepStrictEqual(yield* Queue.takeN(chip.seen, 2), [6, 7], 'the entries already sent are handed over')
        const column = yield* reader(t, { follow: { late: true } })
        // The column says nothing until something happens: entries follow until it has joined.
        const publish = Effect.suspend(() => Effect.flatMap(Ref.get(t.held), head => append(t, head + 1)))
        const joined = yield* Effect.raceFirst(Queue.take(column.seen), Effect.forever(Effect.andThen(publish, Effect.yieldNow)))
        assert.isAbove(joined, 7, 'a reader from now on gets no earlier entry')

        const last = (yield* Ref.get(t.held)) + 1
        yield* append(t, last)
        const after = (from: number) => Array.from({ length: last - from }, (_, index) => from + index + 1)
        assert.deepStrictEqual(yield* Queue.takeN(page.seen, last - 7), after(7))
        assert.deepStrictEqual(yield* Queue.takeN(chip.seen, last - 7), after(7))
        assert.deepStrictEqual(yield* Queue.takeN(column.seen, last - joined), after(joined))

        // The page mounted again names where it stopped, and reads on from its own kept stream.
        yield* Fiber.interrupt(page.fiber)
        yield* append(t, last + 1)
        assert.strictEqual(yield* Queue.take(chip.seen), last + 1)
        const again = yield* reader(t, { linger, follow: { after: String(last) } })
        assert.strictEqual(yield* Queue.take(again.seen), last + 1)
        assert.strictEqual(yield* Ref.get(t.feeds), 1, 'one Stream reached the server')
        assert.strictEqual(yield* Queue.size(t.feedEnded), 0, 'no Cancel reached the server')
      }),
    )

    it.effect('a reader the request in flight cannot serve from its position opens its own', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* append(t, 200)
        const page = yield* reader(t, { follow: { after: '0' } })
        const all = Array.from({ length: 200 }, (_, index) => index + 1)
        assert.deepStrictEqual(yield* Queue.takeN(page.seen, 200), all)
        // More than a request keeps for newcomers was sent: the same position is read again from the server.
        const same = yield* reader(t, { follow: { after: '0' } })
        assert.deepStrictEqual(yield* Queue.takeN(same.seen, 200), all)
        const other = yield* reader(t, { follow: { after: '198' } })
        assert.deepStrictEqual(yield* Queue.takeN(other.seen, 2), [199, 200])
        assert.strictEqual(yield* Ref.get(t.feeds), 3)
      }),
    )

    it.effect('a lingering stream nobody mounts again is cancelled once its time is up', () =>
      Effect.gen(function* () {
        const t = yield* start
        const linger = { key: 'panel-1', duration: '20 millis' } as const
        yield* Stream.runDrain(t.client.stream(feed, { key: 'f' }, { linger }).pipe(Stream.take(1)))
        assert.strictEqual(yield* Queue.take(t.feedEnded), 'f', 'the server sees the stream end')
        yield* Stream.runDrain(t.client.stream(feed, { key: 'f' }, { linger }).pipe(Stream.take(1)))
        assert.strictEqual(yield* Ref.get(t.feeds), 2, 'a mount after it ended opens a new subscription')
      }),
    )

    it.effect('a stream with its own correlation id is not shared', () =>
      Effect.gen(function* () {
        const t = yield* start
        const first = yield* Effect.forkScoped(Stream.runDrain(t.client.stream(feed, { key: 'f' })))
        yield* Queue.take(t.feedStarted)
        const second = yield* Effect.forkScoped(Stream.runDrain(t.client.stream(feed, { key: 'f' }, { correlationId: 'c1' })))
        yield* Queue.take(t.feedStarted)
        assert.strictEqual(yield* Ref.get(t.feeds), 2)
        yield* Fiber.interrupt(first)
        yield* Fiber.interrupt(second)
      }),
    )

    it.effect('a read by id that asks to be remembered is drawn again from memory, a write included, while it reads again', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        assert.strictEqual(t.client.remembered?.('coalesce.read', { key: 'a' }), undefined)
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true, remember: true })
        yield* t.client.invokeById('coalesce.read', { key: 'b' }, { readOnly: true })
        yield* t.client.invoke(write, { key: 'a' })
        assert.strictEqual(t.client.remembered?.('coalesce.read', { key: 'a' }), 'value of a')
        // `b` finished before any write, so it is in memory too: `remembered` reports the last answer of every read. It is
        // never answered as a read, which is the property that matters (`memory never stands in for a read`, below).
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true, remember: true })
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'remembering never stands in for the read')
      }),
    )

    it.effect('views that read the same page within its max age share one answer, until a write that can change it', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        const page = { readOnly: true, maxAge: 60_000 }
        for (const _view of [1, 2, 3]) assert.strictEqual(yield* t.client.invokeById('coalesce.read', { key: 'a' }, page), 'value of a')
        for (const _view of [1, 2, 3]) assert.strictEqual(yield* t.client.invoke(read, { key: 'a' }, { maxAge: 60_000 }), 'value of a')
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'three views by id and three typed ones walked the page once')
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true })
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'a read without a max age always asks the server')
        yield* t.client.invoke(writeElsewhere, { key: 'a' })
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, page)
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'a write that cannot change the page keeps its answer')
        yield* t.client.invoke(writeRead, { key: 'a' })
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, page)
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'a write that can change the page sends the next view to the server')
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true, maxAge: 0 })
        assert.strictEqual(yield* Ref.get(t.reads), 4, 'a max age of 0 takes nothing kept')
      }),
    )

    it.effect('a read answered after a write that cannot change it is kept as fresh; after one that can, the next view asks again', () =>
      Effect.gen(function* () {
        const t = yield* start
        const page = { maxAge: 60_000 }
        const first = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }, page))
        yield* Queue.take(t.readStarted)
        yield* t.client.invoke(writeElsewhere, { key: 'x' })
        yield* Deferred.succeed(t.release, undefined)
        yield* Fiber.join(first)
        yield* t.client.invoke(read, { key: 'a' }, page)
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'the write during the read named something else')

        const other = yield* start
        const second = yield* Effect.forkScoped(other.client.invoke(read, { key: 'a' }, page))
        yield* Queue.take(other.readStarted)
        yield* other.client.invoke(writeRead, { key: 'a' })
        yield* Deferred.succeed(other.release, undefined)
        yield* Fiber.join(second)
        yield* other.client.invoke(read, { key: 'a' }, page)
        assert.strictEqual(yield* Ref.get(other.reads), 2, 'the server may have read it before the write')
      }),
    )

    it.effect('a catalog is read once per kernel generation by every view, and again after a reload or a write that names it', () =>
      Effect.gen(function* () {
        const t = yield* startWith({ catalogs: ['coalesce.*'] })
        yield* Deferred.succeed(t.release, undefined)
        for (const _view of [1, 2, 3]) assert.strictEqual(yield* t.client.invoke(read, { key: 'a' }), 'value of a')
        assert.strictEqual(yield* t.client.invokeById('coalesce.read', { key: 'a' }), 'value of a')
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'four views one after another read the catalog once, by id unvouched included')
        yield* t.client.invoke(read, { key: 'b' })
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'another input is another catalog')

        const reloaded = yield* t.kernel.reload([t.plugin])
        yield* t.client.generations.pipe(
          Stream.filter(generation => generation.id === reloaded.id),
          Stream.runHead,
        )
        yield* t.client.invoke(read, { key: 'a' })
        yield* t.client.invoke(read, { key: 'a' })
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'a new generation reads the catalog again, once')

        // A cold page load measured `ui.contributions` read 3 times more after `docklayout.set` and `webmcp.page`.
        yield* t.client.invoke(write, { key: 'a' })
        yield* t.client.invokeById('coalesce.write', { key: 'a' })
        yield* t.client.invoke(read, { key: 'a' })
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'a write that names nothing leaves the catalog to its generation')

        yield* t.client.invoke(writeRead, { key: 'a' })
        yield* t.client.invoke(read, { key: 'a' })
        assert.strictEqual(yield* Ref.get(t.reads), 4, 'a write that names it reads it again')
      }),
    )

    // A page asked `threads.access` for every thread it opened, of a server without the members plugin (2026-12-26).
    it.effect('a read or a watch of an operation the server does not have is asked once, and again when a reload may have added it', () =>
      Effect.gen(function* () {
        const dial = yield* Socket.WebSocketConstructor
        const asked: Array<string> = []
        // The owner alone hears that an operation is not there; anyone else hears it is not served (`ensureExposed`).
        const t = yield* startWith({ token: 'owner-token' }).pipe(
          Effect.provideService(Socket.WebSocketConstructor, (url, protocols) => {
            const socket = dial(url, protocols)
            const send = socket.send.bind(socket)
            socket.send = data => {
              if (typeof data === 'string' && data.includes('coalesce.added')) asked.push(data)
              send(data)
            }
            return socket
          }),
        )
        const ask = (key: string) => t.client.invokeById('coalesce.added', { key }, { readOnly: true }).pipe(Effect.catch(error => Effect.succeed(error._tag)))
        for (const key of ['a', 'b', 'a']) assert.strictEqual(yield* ask(key), 'ResolutionError')
        assert.strictEqual(asked.length, 1, 'whatever the input, the operation is not there')
        const follow = (key: string) =>
          t.client.stream(addedFeed, { key }).pipe(
            Stream.runHead,
            Effect.map(Option.getOrNull),
            Effect.catch(error => Effect.succeed(error._tag)),
          )
        for (const key of ['a', 'b', 'a']) assert.strictEqual(yield* follow(key), 'ResolutionError')
        assert.strictEqual(asked.length, 2, 'and one watch asked for')

        const later = definePlugin({
          id: 'coalesce-later',
          version: '1.0.0',
          operations: [added, addedFeed],
          setup: Effect.succeed([
            contribute(added).impl({ name: 'impl', run: input => Effect.succeed(`added ${input.key}`) }),
            contribute(addedFeed).impl({ name: 'impl', run: input => Stream.make(`fed ${input.key}`) }),
          ]),
        })
        const reloaded = yield* t.kernel.reload([t.plugin, later])
        yield* t.client.generations.pipe(
          Stream.filter(generation => generation.id === reloaded.id),
          Stream.runHead,
        )
        assert.strictEqual(yield* ask('a'), 'added a')
        assert.strictEqual(yield* follow('a'), 'fed a')
      }),
    )

    // Opening a thread read `ui.contributions` twice (2026-12-26): the view that asked was drawn anew before the answer came.
    it.effect('a catalog whose view is gone when the answer comes is kept for the next view', () =>
      Effect.gen(function* () {
        const t = yield* startWith({ catalogs: ['coalesce.*'] })
        const gone = yield* Effect.forkScoped(t.client.invoke(read, { key: 'a' }))
        assert.strictEqual(yield* Queue.take(t.readStarted), 'a')
        yield* Fiber.interrupt(gone)
        yield* Deferred.succeed(t.release, undefined)
        // Asked later on the same connection, so its answer comes after the other one's.
        yield* t.client.invoke(read, { key: 'b' })
        assert.strictEqual(yield* t.client.invoke(read, { key: 'a' }), 'value of a')
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'one read of each key')
      }),
    )

    // The live server measured 1 513 `messages.list` calls / 693 MB in 5 min: every view of one thread walked the same
    // page again, on every render. An answer `invalidate` drops is read again; one nobody dropped is reused.
    it.effect('a read the client keeps on invalidation is answered again only when invalidated, and `invalidate` by id drops the matching keys alone', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        const kept = { readOnly: true, keep: true }
        for (const _view of [1, 2, 3]) assert.strictEqual(yield* t.client.invokeById('coalesce.read', { key: 'a' }, kept), 'value of a')
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'three views walked the page once')
        assert.strictEqual(
          yield* t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true, maxAge: 60_000 }),
          'value of a',
          'a timed view is answered from the kept one',
        )
        assert.strictEqual(yield* Ref.get(t.reads), 1)
        yield* t.client.invokeById('coalesce.read', { key: 'b' }, kept)

        const invalidate = t.client.invalidate
        assert.isDefined(invalidate, 'a connected client drops answers by pattern')

        yield* invalidate?.({ operations: ['coalesce.write'] })
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'a pattern naming no read drops nothing: the page is still held')

        yield* invalidate?.({ operations: ['coalesce.read'] })
        for (const _view of [1, 2]) assert.strictEqual(yield* t.client.invokeById('coalesce.read', { key: 'a' }, kept), 'value of a')
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'the invalidated page is read again, once, then kept again')

        yield* t.client.invoke(write, { key: 'elsewhere' })
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'a write that names nothing does not make a kept page stale: the agent writes all the time')
        yield* t.client.invoke(writeRead, { key: 'a' })
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 4, 'a write that names the read drops it, and the next view reads it again')
      }),
    )

    // A thread's message event dropped every thread's kept pages: each open view walked its pages again.
    it.effect("`invalidate` with key fields drops only the reads whose input holds them: one thread's event keeps another's pages", () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        const kept = { readOnly: true, keep: true }
        for (const key of ['a', 'b']) yield* t.client.invokeById('coalesce.read', { key }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 2)

        yield* t.client.invalidate?.({ operations: ['coalesce.read'], where: { key: 'a' } }) ?? Effect.void
        yield* t.client.invokeById('coalesce.read', { key: 'b' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 2, "the other key's page is still held")
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'the named key is read again')
      }),
    )

    // Every new message in a busy thread dropped all of its older pages, though a page below the new seq cannot change:
    // scrolling back then waited on the server for pages the client already held.
    it.effect('`invalidate` with `{ above }` keeps the pages whose cursor is at or below it and drops the rest', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        const kept = { readOnly: true, keep: true }
        const pages = [{ key: 't', cursor: 5 }, { key: 't', cursor: 12 }, { key: 't' }]
        for (const page of pages) yield* t.client.invokeById('coalesce.read', page, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 3)

        yield* t.client.invalidate?.({ operations: ['coalesce.read'], where: { key: 't', cursor: { above: 10 } } }) ?? Effect.void
        yield* t.client.invokeById('coalesce.read', { key: 't', cursor: 5 }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'the page below the change is still held')
        yield* t.client.invokeById('coalesce.read', { key: 't', cursor: 12 }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 4, 'the page above the change is read again')
        yield* t.client.invokeById('coalesce.read', { key: 't' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 5, 'a page with no cursor, the newest, is read again')
      }),
    )

    // The sharing key sorts object keys only (never an array's items), and `where` reads an input as JSON: a function in
    // it never reaches the key, and an input holding one is not JSON, so no `where` holds for it.
    it.effect('the client keeps the newest 128 answers: the 129th evicts the oldest, and the rest stay held', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        const kept = { readOnly: true, keep: true }
        const keys = Array.from({ length: 129 }, (_, index) => `page-${index}`)
        yield* Effect.forEach(keys, key => t.client.invokeById('coalesce.read', { key }, kept), { discard: true })
        assert.strictEqual(yield* Ref.get(t.reads), 129)
        yield* t.client.invokeById('coalesce.read', { key: 'page-1' }, kept)
        yield* t.client.invokeById('coalesce.read', { key: 'page-128' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 129, 'the second oldest and the newest are still held')
        yield* t.client.invokeById('coalesce.read', { key: 'page-0' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 130, 'the oldest was evicted and is read again')
      }),
    )

    it.effect('the sharing key and `invalidate` `where` treat arrays, functions, null and nested non-JSON values as before', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* Deferred.succeed(t.release, undefined)
        const kept = { readOnly: true, keep: true }
        const ask = (input: Schema.Json) => t.client.invokeById('coalesce.read', input, kept)
        const reads = () => Ref.get(t.reads)

        yield* ask({ key: 'a', nested: { y: 1, x: [2, 1] }, gone: null })
        yield* ask({ gone: null, nested: { x: [2, 1], y: 1 }, key: 'a' })
        assert.strictEqual(yield* reads(), 1, 'object keys in another order, nested too, share one read')
        yield* ask({ key: 'a', nested: { y: 1, x: [1, 2] }, gone: null })
        assert.strictEqual(yield* reads(), 2, "an array's items in another order are another read")
        yield* ask({ key: 'a', nested: { y: 1, x: [2, 1] } })
        assert.strictEqual(yield* reads(), 3, 'a null field is part of the input')

        // A caller by id can still hand the client a function inside its input.
        const withFunction = Object.defineProperty({ key: 'f' }, 'call', { value: () => 1, enumerable: true })
        yield* ask(withFunction)
        yield* ask({ key: 'f' })
        assert.strictEqual(yield* reads(), 4, 'a function is not part of the key: JSON drops it')

        yield* t.client.invalidate?.({ operations: ['coalesce.read'], where: { key: 'a' } }) ?? Effect.void
        yield* ask({ key: 'a', nested: { y: 1, x: [2, 1] }, gone: null })
        yield* ask({ key: 'a', nested: { y: 1, x: [2, 1] } })
        assert.strictEqual(yield* reads(), 6, 'inputs holding arrays, nested objects and null hold their key field')
        yield* t.client.invalidate?.({ operations: ['coalesce.read'], where: { key: 'f' } }) ?? Effect.void
        yield* ask({ key: 'f' })
        assert.strictEqual(yield* reads(), 6, 'an input holding a function is not JSON: no `where` holds for it')
        yield* t.client.invalidate?.({ operations: ['coalesce.read'], where: { key: 'a', gone: null } }) ?? Effect.void
        yield* ask({ key: 'a', nested: { y: 1, x: [2, 1] } })
        assert.strictEqual(yield* reads(), 6, 'a `where` naming a null field holds only for an input that has it')
        yield* ask({ key: 'a', nested: { y: 1, x: [2, 1] }, gone: null })
        assert.strictEqual(yield* reads(), 7, 'and drops the one that does')
      }),
    )
  })
})
