import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Fiber, Layer, PubSub, Queue, Ref, Schema, Stream } from 'effect'
import { connect } from '../src/client.ts'
import { type Authenticated, type Exposure, layerStaticTokens, serve } from '../src/index.ts'

class Refused extends Schema.TaggedError<Refused>()('Refused', { key: Schema.String }) {}

const read = defineOperation({ id: 'coalesce.read', kind: 'query', input: Schema.Struct({ key: Schema.String }), output: Schema.String, error: Refused })
const write = defineOperation({ id: 'coalesce.write', kind: 'mutation', input: Schema.Struct({ key: Schema.String }), output: Schema.String })
const feed = defineOperation({ id: 'coalesce.feed', kind: 'subscription', input: Schema.Struct({ key: Schema.String }), output: Schema.Number })

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const tokens = new Map([['alice-token', alice]])
const exposed: Exposure = ['coalesce.read', 'coalesce.write', 'coalesce.feed']

/** Counts every run the server makes; reads wait on `release` so the test decides when they answer. */
const start = Effect.gen(function* () {
  const reads = yield* Ref.make(0)
  const writes = yield* Ref.make(0)
  const feeds = yield* Ref.make(0)
  const readStarted = yield* Queue.unbounded<string>()
  const feedStarted = yield* Queue.unbounded<string>()
  const feedEnded = yield* Queue.unbounded<string>()
  const release = yield* Deferred.make<void>()
  const bus = yield* PubSub.unbounded<number>()
  const plugin = definePlugin({
    id: 'coalesce',
    version: '1.0.0',
    operations: [read, write, feed],
    setup: Effect.succeed([
      contribute(read).impl({
        name: 'impl',
        run: input =>
          Ref.update(reads, count => count + 1).pipe(
            Effect.andThen(Queue.offer(readStarted, input.key)),
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(input.key === 'refused' ? Effect.fail(new Refused({ key: input.key })) : Effect.succeed(`value of ${input.key}`)),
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
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: exposed, port: 0 }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(tokens)))
  const client = yield* connect(server.wsUrl, { token: 'alice-token' })

  return { client, reads, writes, feeds, readStarted, feedStarted, feedEnded, release, bus }
})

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
        assert.strictEqual(t.client.remembered?.('coalesce.read', { key: 'b' }), undefined, 'a read that did not ask is not kept')
        yield* t.client.invokeById('coalesce.read', { key: 'a' }, { readOnly: true, remember: true })
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'remembering never stands in for the read')
      }),
    )
  })
})
