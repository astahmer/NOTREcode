import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Deferred, Effect, Fiber, Option, PubSub, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { McpProtocol, McpTest } from 'effect/ai'
import { runsList, runsWatch } from '../../runs/src/contracts.ts'
import { mcpPlugin, mcpRegistrations } from '../src/index.ts'
import { services } from './harness.ts'

const burstSize = 5_000

const ticksList = defineOperation({ id: 'ticks.list', kind: 'query', input: Schema.Struct({}), output: Schema.Int })
const ticksWatch = defineOperation({ id: 'ticks.watch', kind: 'subscription', input: Schema.Struct({}), output: Schema.Int })

const ticksPlugin = (bursts: PubSub.PubSub<void>, drained: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'ticks',
    version: '1.0.0',
    operations: [ticksList, ticksWatch],
    setup: Effect.succeed([
      contribute(ticksList).impl({ name: 'memory', run: () => Effect.succeed(0) }),
      contribute(ticksWatch).impl({
        name: 'memory',
        run: () => Stream.fromPubSub(bursts).pipe(Stream.flatMap(() => Stream.range(1, burstSize).pipe(Stream.ensuring(Deferred.succeed(drained, undefined))))),
      }),
      exposeTools({ name: 'ticks', entries: [{ _tag: 'Resource', uri: 'notrecode://ticks', name: 'ticks', read: 'ticks.list', watch: 'ticks.watch' }] }),
    ]),
  })

const countUpdates = (client: McpTest.Client, first: Deferred.Deferred<void>) =>
  Effect.gen(function* () {
    let updates = 0
    let next = yield* Queue.take(client.notifications).pipe(Effect.timeoutOption('1 second'))
    while (Option.isSome(next)) {
      if (next.value.method === 'notifications/resources/updated') {
        updates++
        if (updates === 1) yield* Deferred.succeed(first, undefined)
      }
      next = yield* Queue.take(client.notifications).pipe(Effect.timeoutOption('1 second'))
    }

    return updates
  })

describe('MCP resource watch', () => {
  it.effect('a burst of watch events reaches a subscribed client as a few resources/updated, not one per event', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const bursts = yield* PubSub.unbounded<void>()
        const drained = yield* Deferred.make<void>()
        const first = yield* Deferred.make<void>()
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), ticksPlugin(bursts, drained)])
        const client = yield* McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: { id: 'alice', kind: 'human' } }), {
          protocols: [McpProtocol.v2025_11_25],
        })
        yield* client.subscribe({ uri: 'notrecode://ticks' })
        const counted = yield* Effect.forkScoped(countUpdates(client, first))
        yield* PubSub.publish(bursts, undefined)
        yield* Deferred.await(drained)
        // TestClock holds the 250 ms window still until the whole burst has drained, so scheduler load cannot split it.
        yield* TestClock.adjust('300 millis')
        yield* Deferred.await(first)
        yield* TestClock.adjust('1 second')
        const updates = yield* Fiber.join(counted)
        assert.isAtLeast(updates, 1)
        assert.isAtMost(updates, 5)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('the runs resource watches from now: it does not replay the whole run journal on every serve start', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<typeof runsWatch.input.Type>()
        const runsStub = definePlugin({
          id: 'runs-stub',
          version: '1.0.0',
          operations: [runsList, runsWatch],
          setup: Effect.succeed([
            contribute(runsList).impl({ name: 'empty', run: () => Effect.succeed([]) }),
            contribute(runsWatch).impl({ name: 'recording', run: input => Stream.fromEffect(Deferred.succeed(started, input)).pipe(Stream.drain) }),
          ]),
        })
        const kernel = yield* makeKernel([mcpPlugin({}), runsStub])
        yield* McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: { id: 'alice', kind: 'human' } }), { protocols: [McpProtocol.v2025_11_25] })
        assert.deepStrictEqual(yield* Deferred.await(started), { fromNow: true })
      }),
    ).pipe(Effect.provide(services())),
  )
})
