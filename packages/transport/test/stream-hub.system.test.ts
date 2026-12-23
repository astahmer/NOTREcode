import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Deferred, Effect, Layer, PubSub, Queue, Ref, Stream } from 'effect'
import { connect, type TransportClient } from '../src/client.ts'
import { type Authenticated, type Exposure, layerStaticTokens, serve } from '../src/index.ts'
import { makeFixtures, ownFeed, sharedFeed } from './fixtures.ts'

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const exposed: Exposure = ['test.shared.feed', 'test.own.feed']
const tokens = new Map([['alice-token', alice]])

const start = () =>
  Effect.gen(function* () {
    const fixtures = yield* makeFixtures
    const kernel = yield* makeKernel([fixtures.plugin])
    const server = yield* serve({ expose: exposed, port: 0 }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(tokens)))
    const first = yield* connect(server.wsUrl, { token: 'alice-token' })
    const second = yield* connect(server.wsUrl, { token: 'alice-token' })

    return { ...fixtures, server, first, second }
  })

/**
 * Offers elements until the late subscriber received one: the feed is live, so a subscriber that attached while it runs
 * starts on the next element. Bounded, and driven by real progress rather than by a sleep.
 */
const untilLate = (options: { readonly bus: PubSub.PubSub<number>; readonly late: Queue.Queue<number>; readonly from: number }) =>
  Effect.gen(function* () {
    let next = options.from
    while ((yield* Queue.size(options.late)) === 0) {
      if (next >= options.from + 200) return yield* Effect.die('the late subscriber never received an element')
      next += 1
      yield* PubSub.publish(options.bus, next)
      // The subscribers deliver on their own fibers: let them run before offering again.
      yield* Effect.yieldNow
    }

    return next
  })

/** What the queue holds up to `last`: elements sent close together land in one message, so the wait is on the element. */
const through = (queue: Queue.Queue<number>, last: number) =>
  Effect.gen(function* () {
    const values = [yield* Queue.take(queue)]
    while (values.at(-1) !== last) values.push(yield* Queue.take(queue))

    return values
  })

describe('a streamed read', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(it => {
    it.effect('a fanout stream runs and encodes once for two subscribers; the late one starts on the next element', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const early = yield* Queue.unbounded<number>()
        const late = yield* Queue.unbounded<number>()
        const collect = (client: TransportClient, into: Queue.Queue<number>) =>
          Stream.runForEach(client.stream(sharedFeed, {}), value => Queue.offer(into, value))
        yield* Effect.forkScoped(collect(installation.first, early))
        yield* Deferred.await(installation.shared.started)
        yield* Effect.forkScoped(collect(installation.second, late))
        const last = yield* untilLate({ bus: installation.shared.bus, late, from: 0 })
        assert.strictEqual(yield* Ref.get(installation.shared.runs), 1, 'one run and one encoding for both subscribers')
        const published = Array.from({ length: last }, (_, index) => index + 1)
        const earlyValues = yield* Queue.takeN(early, last)
        const lateValues = yield* through(late, last)
        assert.deepStrictEqual(earlyValues, published, 'the first subscriber received every element')
        assert.isAbove(lateValues.length, 0, 'the late subscriber received the next element')
        assert.deepStrictEqual(lateValues, published.slice(published.indexOf(lateValues[0] ?? 0)), 'and no gap after it')
      }),
    )

    it.effect('a stream without the fanout contract keeps a run per subscriber', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const early = yield* Queue.unbounded<number>()
        const late = yield* Queue.unbounded<number>()
        yield* Effect.forkScoped(Stream.runForEach(installation.first.stream(ownFeed, {}), value => Queue.offer(early, value)))
        yield* Deferred.await(installation.own.started)
        yield* Effect.forkScoped(Stream.runForEach(installation.second.stream(ownFeed, {}), value => Queue.offer(late, value)))
        yield* untilLate({ bus: installation.own.bus, late, from: 0 })
        assert.strictEqual(yield* Ref.get(installation.own.runs), 2, 'each subscriber ran the source')
      }),
    )
  })
})
