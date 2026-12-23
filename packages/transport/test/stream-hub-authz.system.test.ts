import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Deferred, Effect, Exit, Layer, Option, PubSub, Queue, Ref, Stream } from 'effect'
import { connect, type TransportClient } from '../src/client.ts'
import { type Authenticated, type Exposure, layerStaticTokens, serve } from '../src/index.ts'
import { makeStreamHub, type SharedElement, StreamConsumerLagged } from '../src/stream-hub.ts'
import { makeFixtures, sharedFeed } from './fixtures.ts'

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }

/**
 * The same caller with two grants: the grant is part of the hub's key, so these two tokens are two reads of the feed.
 * Both may call it, which leaves the grant — not the exposure — as the only thing separating them.
 */
const narrow: Authenticated = { ...alice, granted: new Set(['test.shared.feed']) }
const wide: Authenticated = { ...alice, granted: new Set(['test.shared.feed', 'test.own.feed']) }

const openTokens = new Map([
  ['narrow-token', narrow],
  ['wide-token', wide],
])

/** Bob is exposed nothing: a predicate over the participant, so the exposure itself is what refuses him. */
const bob: Authenticated = { participant: { id: 'bob', kind: 'human' }, scope: { project: 'p1' } }
const aliceOnly: Exposure = (operation, participant) => operation.id === 'test.shared.feed' && participant.id === 'alice'
const refusedTokens = new Map([
  ['alice-token', alice],
  ['bob-token', bob],
])

const start = (options: { readonly tokens: ReadonlyMap<string, Authenticated>; readonly expose: Exposure }) =>
  Effect.gen(function* () {
    const fixtures = yield* makeFixtures
    const kernel = yield* makeKernel([fixtures.plugin])
    const server = yield* serve({ expose: options.expose, port: 0 }).pipe(
      Effect.provideService(Kernel, kernel),
      Effect.provide(layerStaticTokens(options.tokens)),
    )

    return { ...fixtures, server }
  })

/** One client's view of the shared feed, into the queue the test waits on. */
const collector = (client: TransportClient, into: Queue.Queue<number>) => Stream.runForEach(client.stream(sharedFeed, {}), value => Queue.offer(into, value))

/**
 * Offers elements until every subscriber received one: the feed is live, so a subscriber that attached while it runs
 * starts on the next element. Bounded, and driven by real progress rather than by a sleep.
 */
const untilEveryReceived = (bus: PubSub.PubSub<number>, queues: ReadonlyArray<Queue.Queue<number>>) =>
  Effect.gen(function* () {
    let next = 0
    for (let turn = 0; turn < 200; turn += 1) {
      const sizes = yield* Effect.forEach(queues, queue => Queue.size(queue))
      if (sizes.every(size => size > 0)) return
      next += 1
      yield* PubSub.publish(bus, next)
      yield* Effect.yieldNow
    }
    return yield* Effect.die('a subscriber never received an element')
  })

const exitError = <A, E>(exit: Exit.Exit<A, E>): E | undefined => (Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined)

describe('the stream hub authorizes each subscriber', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(it => {
    it.effect('two callers whose grants differ on one fanout read enter the source twice, and the same grant shares the run', () =>
      Effect.gen(function* () {
        const installation = yield* start({ tokens: openTokens, expose: ['test.shared.feed', 'test.own.feed'] })
        const narrowSeen = yield* Queue.unbounded<number>()
        const wideSeen = yield* Queue.unbounded<number>()
        const narrowClient = yield* connect(installation.server.wsUrl, { token: 'narrow-token' })
        yield* Effect.forkScoped(collector(narrowClient, narrowSeen))
        yield* Deferred.await(installation.shared.started)

        const wideClient = yield* connect(installation.server.wsUrl, { token: 'wide-token' })
        yield* Effect.forkScoped(collector(wideClient, wideSeen))
        yield* untilEveryReceived(installation.shared.bus, [narrowSeen, wideSeen])
        assert.strictEqual(yield* Ref.get(installation.shared.runs), 2, 'a different grant is a different read: the source ran once per caller')

        // The trap: the same participant, scope and grant is one key by design, so this caller joins the first run.
        const twinSeen = yield* Queue.unbounded<number>()
        const twin = yield* connect(installation.server.wsUrl, { token: 'narrow-token' })
        yield* Effect.forkScoped(collector(twin, twinSeen))
        yield* untilEveryReceived(installation.shared.bus, [narrowSeen, wideSeen, twinSeen])
        assert.strictEqual(yield* Ref.get(installation.shared.runs), 2, 'the same grant shares the run instead of opening a third')
      }),
    )

    it.effect('a caller outside the exposure is refused before the source is entered again, while the first keeps receiving', () =>
      Effect.gen(function* () {
        const installation = yield* start({ tokens: refusedTokens, expose: aliceOnly })
        const seen = yield* Queue.unbounded<number>()
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        yield* Effect.forkScoped(collector(client, seen))
        yield* Deferred.await(installation.shared.started)
        yield* PubSub.publish(installation.shared.bus, 1)
        assert.strictEqual(yield* Queue.take(seen), 1)

        // Bounded: a caller that attached instead of being refused would wait for an element, and this names that.
        const outsider = yield* connect(installation.server.wsUrl, { token: 'bob-token' })
        const attempt = yield* Stream.runDrain(outsider.stream(sharedFeed, {}).pipe(Stream.take(1))).pipe(Effect.timeout('5 seconds'), Effect.exit)
        assert.instanceOf(exitError(attempt), OperationDenied, 'the caller outside the exposure is refused before it attaches')
        assert.strictEqual(yield* Ref.get(installation.shared.runs), 1, 'the refused caller never entered the source')

        yield* PubSub.publish(installation.shared.bus, 2)
        assert.strictEqual(yield* Queue.take(seen), 2, 'the caller already on the run kept receiving')
      }),
    )
  })
})
describe('the stream hub drops only the subscriber that fell behind', () => {
  it.effect('a subscriber whose own read is smaller than the hub buffer is told Lagged, and the other keeps every element', () =>
    Effect.gen(function* () {
      const hub = yield* makeStreamHub({ buffer: 4 })
      const upstream = yield* Queue.unbounded<SharedElement>()
      const source = Stream.fromQueue(upstream)
      const element = (output: number): SharedElement => ({ output, cursor: String(output), encoded: JSON.stringify(output) })

      // Reading one element is the slow subscriber's whole budget: it stays there until the test lets it go, so the hub
      // buffers behind it.
      const slowSeen = yield* Queue.unbounded<number>()
      const took = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const slowExit = yield* Deferred.make<Exit.Exit<void, unknown>>()
      const slow = hub.subscribe({ key: 'feed', operationId: 'test.shared.feed', source })
      yield* Effect.forkScoped(
        slow.pipe(
          Stream.runForEach(item =>
            Queue.offer(slowSeen, Number(item.output)).pipe(Effect.andThen(Deferred.succeed(took, undefined)), Effect.andThen(Deferred.await(release))),
          ),
          Effect.exit,
          Effect.flatMap(exit => Deferred.succeed(slowExit, exit)),
        ),
      )
      const fastSeen = yield* Queue.unbounded<number>()
      const fast = hub.subscribe({ key: 'feed', operationId: 'test.shared.feed', source })
      yield* Effect.forkScoped(fast.pipe(Stream.runForEach(item => Queue.offer(fastSeen, Number(item.output)))))

      // One element per step, each awaited at the fast subscriber, so the hub offers into a queue that keeps draining:
      // the slow subscriber's queue is the only one that fills.
      const publish = (output: number) =>
        Effect.gen(function* () {
          yield* Queue.offer(upstream, element(output))
          assert.strictEqual(yield* Queue.take(fastSeen), output, 'the subscriber that kept up received every element')
        })
      yield* publish(1)
      yield* Deferred.await(took)
      // One element is read, the hub holds four for the slow subscriber, and the sixth no longer fits.
      yield* publish(2)
      yield* publish(3)
      yield* publish(4)
      yield* publish(5)
      yield* publish(6)
      // The dropped subscriber left the run: the element after the one that dropped it still arrives.
      yield* publish(7)

      yield* Deferred.succeed(release, undefined)
      const lag = exitError(yield* Deferred.await(slowExit))
      assert.instanceOf(lag, StreamConsumerLagged, 'only the subscriber that fell behind is told the hub dropped it')
      assert.deepStrictEqual(Array.from(yield* Queue.takeAll(slowSeen)), [1, 2, 3, 4, 5], 'it still reads what the hub queued before dropping it')
      assert.strictEqual(lag instanceof StreamConsumerLagged ? lag.cursor : 'none', '5', 'so it resumes after the last of those: nothing twice, nothing missed')
    }),
  )
})
