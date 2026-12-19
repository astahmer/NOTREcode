import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { connect } from '@notrecode/transport/client'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { KernelClient } from '../src/client.ts'
import { queryAnswers } from '../src/query-answers.ts'

/**
 * A declared query's reads are reads: two badges or status items asking the same operation and input at once must
 * reach the server once, not twice, and must not invalidate another query in flight.
 */

const read = defineOperation({ id: 'query-answers.read', kind: 'query', input: Schema.Struct({}), output: Schema.String })

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: {} }
const tokens = new Map([['alice-token', alice]])

const start = Effect.gen(function* () {
  const reads = yield* Ref.make(0)
  const started = yield* Queue.unbounded<void>()
  const release = yield* Deferred.make<void>()
  const plugin = definePlugin({
    id: 'query-answers-fixture',
    version: '1.0.0',
    operations: [read],
    setup: Effect.succeed([
      contribute(read).impl({
        name: 'impl',
        run: () =>
          Ref.update(reads, count => count + 1).pipe(Effect.andThen(Queue.offer(started, undefined)), Effect.andThen(Deferred.await(release)), Effect.as('ok')),
      }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: ['query-answers.read'], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(tokens)),
  )
  const client = yield* connect(server.wsUrl, { token: 'alice-token' })

  return { client, reads, started, release }
})

describe('queryAnswers', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('two identical declared queries in flight share one server call', () =>
      Effect.gen(function* () {
        const t = yield* start
        const readOnce = Stream.runCollect(queryAnswers({ operation: 'query-answers.read' }).pipe(Stream.take(1))).pipe(
          Effect.provideService(KernelClient, KernelClient.of(t.client)),
        )
        const both = yield* Effect.forkScoped(Effect.all([readOnce, readOnce], { concurrency: 'unbounded' }))
        yield* Queue.take(t.started)
        yield* Deferred.succeed(t.release, undefined)
        const answers = yield* Fiber.join(both)
        assert.deepStrictEqual(answers, [['ok'], ['ok']])
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'one Invoke reached the server for both declared queries')
      }),
    )
  })
})

/** A page connection that answers every read with how many reads it served, and follows no watch. */
const countingClient = (reads: Ref.Ref<number>) =>
  KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: () => Effect.die('a declared query reads by id'),
    invokeById: () => Ref.updateAndGet(reads, count => count + 1),
    stream: () => Stream.die('this query names no watch'),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/**
 * An idle page with a status item that names no watch (live recording, 2026-12-19: `runs.statusLines`,
 * `processes.statusLines` and `budgets.status` each read 11 times in 5 min) reads it once, then only on the safety net.
 */
describe('queryAnswers without a watch', () => {
  it.effect('ten idle minutes read the query three times: at mount, then every 5 min', () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0)
      const answering = yield* queryAnswers({ operation: 'query-answers.read' }).pipe(
        Stream.runDrain,
        Effect.provideService(KernelClient, countingClient(reads)),
        Effect.forkChild,
      )
      for (let second = 0; second < 600; second++) yield* TestClock.adjust('1 second')
      yield* Fiber.interrupt(answering)
      assert.strictEqual(yield* Ref.get(reads), 3)
    }),
  )
})
