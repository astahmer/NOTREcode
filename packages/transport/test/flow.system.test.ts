import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Deferred, Effect, Fiber, PubSub, Queue, Ref, Schema, Stream } from 'effect'
import { type Backlog, connect, type StreamLag } from '../src/client.ts'
import { type Authenticated, layerStaticTokens, type ProtocolRange, serve } from '../src/index.ts'
import { negotiate } from '../src/protocol.ts'
import { burst, flood, itemsGet, makeFixtures, sharedFeed, whoami } from './fixtures.ts'

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const tokens = new Map([['alice-token', alice]])
const expose = ['test.whoami', 'items.get', 'test.flood', 'test.burst', 'test.shared.feed']

const window = 8
const buffer = 16

const start = (options: { readonly protocol?: ProtocolRange } = {}) =>
  Effect.gen(function* () {
    const fixtures = yield* makeFixtures
    const kernel = yield* makeKernel([fixtures.plugin])
    const server = yield* serve({ expose, streamBuffer: buffer, protocol: options.protocol }).pipe(
      Effect.provideService(Kernel, kernel),
      Effect.provide(layerStaticTokens(tokens)),
    )

    return { ...fixtures, kernel, server }
  })

/** Hundreds of frames over a real socket with a credit round trip every few elements: no sleeps, but slow on a loaded machine. */
const socketTimeout = 5_000

const seqs = (count: number) => Array.from({ length: count }, (_, index) => index + 1)

/**
 * Consumes `total` flood items, stalling after the third until `release` opens. Records each item, the largest backlog
 * the client held and every lag it was told about.
 */
const slowConsumer = (options: {
  readonly items: Stream.Stream<{ readonly seq: number }, unknown>
  readonly backlog: Effect.Effect<Backlog>
  readonly total: number
  readonly release: Deferred.Deferred<void>
}) =>
  Effect.gen(function* () {
    const seen: Array<number> = []
    const largest = yield* Ref.make(0)
    const fiber = yield* options.items.pipe(
      Stream.tap(item =>
        Effect.gen(function* () {
          seen.push(item.seq)
          const backlog = yield* options.backlog
          yield* Ref.update(largest, current => Math.max(current, backlog.queued))
          if (seen.length === 3) yield* Deferred.await(options.release)
        }),
      ),
      Stream.take(options.total),
      Stream.runDrain,
      Effect.forkScoped,
    )

    return { seen, largest, fiber }
  })

describe('transport flow control', () => {
  it('negotiation picks the highest common version, or none', () => {
    assert.strictEqual(negotiate({ min: 1, max: 2 }, { min: 1, max: 2 }), 2)
    assert.strictEqual(negotiate({ min: 1, max: 1 }, { min: 1, max: 2 }), 1)
    assert.strictEqual(negotiate({ min: 1, max: 3 }, { min: 2, max: 5 }), 3)
    assert.isUndefined(negotiate({ min: 2, max: 2 }, { min: 1, max: 1 }))
    assert.isUndefined(negotiate({ min: 1, max: 1 }, { min: 2, max: 2 }))
  })

  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect(
      'a slow consumer of a fast stream keeps a bounded backlog, gets Lagged, then resumes from its cursor without gaps',
      () =>
        Effect.gen(function* () {
          const installation = yield* start()
          const client = yield* connect(installation.server.wsUrl, { token: 'alice-token', streamWindow: window })
          assert.strictEqual(yield* client.protocol, 2)
          const lags = yield* Queue.unbounded<StreamLag>()
          const release = yield* Deferred.make<void>()
          const consumer = yield* slowConsumer({
            items: client.stream(flood, {}, { onLagged: lag => Queue.offer(lags, lag) }),
            backlog: client.backlog,
            total: 60,
            release,
          })

          // The consumer is stalled: the server ends the flood instead of reading further ahead of it.
          yield* Queue.take(installation.floodEnded)
          const pulled = yield* Ref.get(installation.pulled)
          assert.isAtMost(pulled, window + buffer + 2, 'the server read at most the credit, its buffer, and the element that overflowed it')
          assert.isAtMost((yield* client.backlog).queued, window, 'the client holds at most its window')

          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(consumer.fiber)
          assert.deepStrictEqual(consumer.seen, seqs(60), 'every element once, in order, across the lag')
          const first = yield* Queue.take(lags)
          assert.isAtLeast(Number(first.cursor), 3)
          assert.isAtMost(Number(first.cursor), window, 'the lag cursor is the last element sent, inside the first credit')
          assert.isAtMost(yield* Ref.get(consumer.largest), window)
        }),
      socketTimeout,
    )

    it.effect(
      'a stream with no cursor cannot lag: the server backpressures it and every element arrives once',
      () =>
        Effect.gen(function* () {
          const installation = yield* start()
          const client = yield* connect(installation.server.wsUrl, { token: 'alice-token', streamWindow: window })
          const lags = yield* Ref.make(0)
          const largest = yield* Ref.make(0)
          const received = yield* client.stream(burst, { count: 200 }, { onLagged: () => Ref.update(lags, count => count + 1) }).pipe(
            Stream.tap(() => Effect.flatMap(client.backlog, backlog => Ref.update(largest, current => Math.max(current, backlog.queued)))),
            Stream.runCollect,
          )
          assert.deepStrictEqual(Array.from(received), seqs(200))
          assert.strictEqual(yield* Ref.get(lags), 0)
          assert.isAtMost(yield* Ref.get(largest), window)
        }),
      socketTimeout,
    )

    it.effect(
      'a stalled listener of a shared feed holds its credit, so the source never runs a second window ahead',
      () =>
        Effect.gen(function* () {
          const installation = yield* start()
          const client = yield* connect(installation.server.wsUrl, { token: 'alice-token', streamWindow: window })
          assert.strictEqual(yield* client.protocol, 2)
          const release = yield* Deferred.make<void>()
          // The stalled listener takes one element and never asks for a second: it never earns that credit back.
          yield* client.stream(sharedFeed, {}).pipe(
            Stream.tap(() => Deferred.await(release)),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          )
          yield* Deferred.await(installation.shared.started)

          const seen: Array<number> = []
          const keeping = yield* client.stream(sharedFeed, {}).pipe(
            Stream.tap(value => Effect.sync(() => seen.push(value))),
            Stream.take(4 * window),
            Stream.runDrain,
            Effect.forkScoped,
          )
          // A live feed delivers to the listeners attached when it publishes, so offer until the one that keeps up is full.
          let offered = 0
          let turns = 0
          while (turns++ < 2_000) {
            offered += 1
            yield* PubSub.publish(installation.shared.bus, offered)
            yield* Effect.yieldNow
            if (offered > 8 * window) break
          }
          // The shared source is read no faster than its slowest listener: the one that keeps up gets at most a window.
          assert.isAtMost(seen.length, window, 'the shared feed handed the listener that keeps up at most its window')
          assert.deepStrictEqual(seen, seqs(seen.length), 'and what it read arrived in order, without a gap')

          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(keeping)
        }),
      socketTimeout,
    )

    it.effect(
      'mixed versions: a version-1 server and a version-2 client agree on 1; the client still bounds and resumes',
      () =>
        Effect.gen(function* () {
          const installation = yield* start({ protocol: { min: 1, max: 1 } })
          const client = yield* connect(installation.server.wsUrl, { token: 'alice-token', streamWindow: window })
          assert.strictEqual(yield* client.protocol, 1)
          assert.strictEqual((yield* client.invoke(whoami, {})).participant, 'alice')
          const lags = yield* Ref.make(0)
          const release = yield* Deferred.make<void>()
          const consumer = yield* slowConsumer({
            items: client.stream(flood, {}, { onLagged: () => Ref.update(lags, count => count + 1) }),
            backlog: client.backlog,
            total: 40,
            release,
          })
          // Without credits the server floods; the client cancels at its window instead of queueing the rest.
          yield* Queue.take(installation.floodEnded)
          assert.isAtMost((yield* client.backlog).queued, window)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(consumer.fiber)
          assert.deepStrictEqual(consumer.seen, seqs(40))
          assert.isAtLeast(yield* Ref.get(lags), 1)
          assert.isAtMost(yield* Ref.get(consumer.largest), window)
        }),
      socketTimeout,
    )

    it.effect('no common version: the connection is refused with a recovery hint, in both directions', () =>
      Effect.gen(function* () {
        const newer = yield* start({ protocol: { min: 2, max: 2 } })
        const old = yield* Effect.flip(connect(newer.server.wsUrl, { token: 'alice-token', protocol: { min: 1, max: 1 } }))
        assert.strictEqual(old._tag, 'ProtocolError')
        assert.strictEqual(old._tag === 'ProtocolError' ? old.kind : undefined, 'version')
        assert.include(old.message, 'server speaks 2–2')
        assert.include('hint' in old ? old.hint : '', 'upgrade the client')

        const older = yield* start({ protocol: { min: 1, max: 1 } })
        const ahead = yield* Effect.flip(connect(older.server.wsUrl, { token: 'alice-token', protocol: { min: 2, max: 2 } }))
        assert.strictEqual(ahead._tag === 'ProtocolError' ? ahead.kind : undefined, 'version')
        assert.include('hint' in ahead ? ahead.hint : '', 'upgrade the server')
      }),
    )

    it.effect('a drifted contract is refused before the call is sent; matching contracts and version-1 servers pass', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        // The client's copy of items.get from another plugin version: its output gained a required field.
        const drifted = defineOperation({
          id: itemsGet.id,
          kind: 'query',
          input: itemsGet.input,
          output: Schema.Struct({ id: Schema.String, at: Schema.Date, owner: Schema.String }),
        })
        const refused = yield* Effect.flip(client.invoke(drifted, { id: 'i1' }))
        assert.strictEqual(refused._tag === 'ProtocolError' ? refused.kind : undefined, 'contract')
        assert.include(refused.message, 'items.get')
        assert.include('hint' in refused ? refused.hint : '', 'operations.contracts')
        const driftedStream = defineOperation({ id: flood.id, kind: 'subscription', input: flood.input, output: Schema.Struct({ seq: Schema.String }) })
        const streamRefused = yield* Effect.flip(Stream.runDrain(client.stream(driftedStream, {})))
        assert.strictEqual(streamRefused._tag === 'ProtocolError' ? streamRefused.kind : undefined, 'contract')
        assert.strictEqual((yield* client.invoke(itemsGet, { id: 'i1' })).id, 'i1', 'the matching contract still runs')

        const legacy = yield* start({ protocol: { min: 1, max: 1 } })
        const unchecked = yield* connect(legacy.server.wsUrl, { token: 'alice-token' })
        const decoded = yield* Effect.flip(unchecked.invoke(drifted, { id: 'i1' }))
        assert.strictEqual(decoded._tag, 'ProtocolError', 'a version-1 server sends no fingerprints, so only decoding catches the drift')
        assert.isUndefined(decoded._tag === 'ProtocolError' ? decoded.kind : 'x')
      }),
    )
  })
})
