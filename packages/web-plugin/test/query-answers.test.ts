import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type GenerationInfo, Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { connect, type ConnectionStatus } from '@notrecode/transport/client'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Queue, Ref, Schema, Stream, SubscriptionRef } from 'effect'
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

/**
 * The server-clients and access-requests badges re-read on every `inbox.watch` event, whatever its kind (scratch
 * recording, 2026-12-20: 13 `inbox.list` and 13 `web.accessRequests` in 5 min, one per inbox burst). A badge's
 * `watchOnly` narrows the events it reads on, so another kind's notices never move it. The narrowing is the page's: sent as
 * the watch's input, each badge opened a subscription of its own (budget run, 2026-12-24: 3 `inbox.changes` on a cold load).
 */
describe('queryAnswers narrowed to some of a watch’s events', () => {
  const kind = 'server-clients.new'
  const readsAfter = (event: Schema.Json) =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0)
      const followed = yield* Ref.make<ReadonlyArray<unknown>>([])
      const events = yield* Queue.unbounded<Schema.Json>()
      const client = KernelClient.of({
        ...countingClient(reads),
        stream: (operation, input) =>
          Stream.fromQueue(events).pipe(
            Stream.mapEffect(sent => Schema.decodeUnknownEffect(operation.output)(sent).pipe(Effect.orDie)),
            Stream.onStart(Ref.update(followed, inputs => [...inputs, input])),
          ),
      })
      const answering = yield* queryAnswers({ operation: 'query-answers.read', watch: 'inbox.changes', watchOnly: { kind }, watchSnapshot: false }).pipe(
        Stream.runDrain,
        Effect.provideService(KernelClient, client),
        Effect.forkChild,
      )
      yield* TestClock.adjust('1 second')
      yield* Queue.offer(events, event)
      yield* TestClock.adjust('1 second')
      yield* Fiber.interrupt(answering)
      assert.deepStrictEqual(yield* Ref.get(followed), [{}], 'the watch is asked for like every other badge asks for it, so they share it')

      return yield* Ref.get(reads)
    })

  it.effect('reads again on an event of its kind, and on one that names no kind', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* readsAfter({ kind }), 2)
      assert.strictEqual(yield* readsAfter({}), 2)
    }),
  )

  it.effect('reads nothing on an event of another kind', () => Effect.map(readsAfter({ kind: 'web.access-request' }), reads => assert.strictEqual(reads, 1)))
})

/**
 * A badge read once at mount, opened its watch only once that read answered, then read again on the watch's first
 * snapshot (scratch recording, 2026-12-20: `processes.count`, `installation.updates`, `agents.list` and `projects.list`
 * each read twice at mount, 1 to 7 s apart). Opened before the mount read, the watch's events that arrive while it is in
 * flight are what it reads; an event after its answer is news.
 */
describe('queryAnswers at mount', () => {
  const generation = (id: number): GenerationInfo => ({
    id,
    identity: `g${String(id)}`,
    plugins: [],
    changes: { added: [], removed: [], changed: [] },
    diagnostics: [],
  })
  const mounted = (watch: { readonly watchSnapshot?: boolean } = {}) =>
    Effect.gen(function* () {
      const steps = yield* Ref.make<ReadonlyArray<string>>([])
      const answer = yield* Deferred.make<void>()
      const events = yield* Queue.unbounded<Schema.Json>()
      const status = yield* SubscriptionRef.make<ConnectionStatus>('connected')
      const generations = yield* Queue.unbounded<GenerationInfo>()
      const client = KernelClient.of({
        ...countingClient(yield* Ref.make(0)),
        status: SubscriptionRef.changes(status),
        generations: Stream.fromQueue(generations),
        invokeById: () => Ref.update(steps, done => [...done, 'read']).pipe(Effect.andThen(Deferred.await(answer)), Effect.as('ok')),
        stream: operation =>
          Stream.fromQueue(events).pipe(
            Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie)),
            Stream.onStart(Ref.update(steps, done => [...done, 'watch'])),
          ),
      })
      const answering = yield* queryAnswers({ operation: 'query-answers.read', watch: 'inbox.watch', ...watch }).pipe(
        Stream.runDrain,
        Effect.provideService(KernelClient, client),
        Effect.forkChild,
      )
      yield* TestClock.adjust('10 millis')
      const reads = Ref.get(steps).pipe(Effect.map(done => done.filter(step => step === 'read').length))

      return { steps, answer, events, status, generations, answering, reads }
    })

  it.effect('opens the watch before the mount read, and a snapshot arriving while that read is in flight reads nothing more', () =>
    Effect.gen(function* () {
      const m = yield* mounted()
      yield* Queue.offer(m.events, { kind: 'snapshot' })
      yield* TestClock.adjust('1 second')
      yield* Deferred.succeed(m.answer, undefined)
      yield* TestClock.adjust('1 second')
      yield* Fiber.interrupt(m.answering)
      assert.deepStrictEqual(yield* Ref.get(m.steps), ['watch', 'read'])
    }),
  )

  // A count runs for seconds: a change the server sends after its snapshot, while that read is in flight, may postdate
  // what the read saw, so the answer cannot be trusted to hold it.
  it.effect('a change arriving after the snapshot while the mount read is in flight reads once more after its answer', () =>
    Effect.gen(function* () {
      const m = yield* mounted()
      yield* Queue.offer(m.events, { kind: 'snapshot' })
      yield* TestClock.adjust('1 second')
      yield* Queue.offer(m.events, { kind: 'change' })
      yield* TestClock.adjust('1 second')
      yield* Deferred.succeed(m.answer, undefined)
      yield* TestClock.adjust('1 second')
      yield* Fiber.interrupt(m.answering)
      assert.strictEqual(yield* m.reads, 2)
    }),
  )

  it.effect('a watch that sends no snapshot reads again for a change arriving while the mount read is in flight', () =>
    Effect.gen(function* () {
      const m = yield* mounted({ watchSnapshot: false })
      yield* Queue.offer(m.events, { kind: 'change' })
      yield* TestClock.adjust('1 second')
      yield* Deferred.succeed(m.answer, undefined)
      yield* TestClock.adjust('1 second')
      yield* Fiber.interrupt(m.answering)
      assert.strictEqual(yield* m.reads, 2)
    }),
  )

  it.effect('an event after the mount read answered reads again', () =>
    Effect.gen(function* () {
      const m = yield* mounted()
      yield* Deferred.succeed(m.answer, undefined)
      yield* TestClock.adjust('1 second')
      yield* Queue.offer(m.events, { kind: 'change' })
      yield* TestClock.adjust('1 second')
      yield* Fiber.interrupt(m.answering)
      assert.strictEqual(yield* m.reads, 2)
    }),
  )

  // A watch that had sent nothing before the drop has no cursor to resume from, so it stays silent about what changed.
  it.effect('a connection that is back after a drop reads again, once, whether or not the watch sends its snapshot again', () =>
    Effect.gen(function* () {
      for (const again of [[], [{ kind: 'snapshot' }]]) {
        const m = yield* mounted()
        yield* Deferred.succeed(m.answer, undefined)
        yield* TestClock.adjust('1 second')
        assert.strictEqual(yield* m.reads, 1)
        yield* SubscriptionRef.set(m.status, 'reconnecting')
        yield* TestClock.adjust('1 second')
        assert.strictEqual(yield* m.reads, 1, 'nothing is read while the connection is down')
        yield* SubscriptionRef.set(m.status, 'connected')
        yield* Queue.offerAll(m.events, again)
        yield* TestClock.adjust('1 second')
        yield* Fiber.interrupt(m.answering)
        assert.strictEqual(yield* m.reads, 2)
      }
    }),
  )

  // A settings write replaces the plugins and starts the watch over: with no snapshot it cannot tell what it missed.
  it.effect('the server’s plugins being replaced reads again under a watch without a snapshot, and leaves the other to its snapshot', () =>
    Effect.gen(function* () {
      for (const [watchSnapshot, expected] of [
        [false, 2],
        [true, 1],
      ] as const) {
        const m = yield* mounted({ watchSnapshot })
        yield* Queue.offer(m.generations, generation(1))
        yield* Deferred.succeed(m.answer, undefined)
        yield* TestClock.adjust('1 second')
        assert.strictEqual(yield* m.reads, 1, 'the generation the page opened on is no change')
        yield* Queue.offer(m.generations, generation(2))
        yield* TestClock.adjust('1 second')
        yield* Fiber.interrupt(m.answering)
        assert.strictEqual(yield* m.reads, expected)
      }
    }),
  )

  // "Running here" follows `runs.watchLifecycle`: with twenty turns at work its events never pause for the quiet time.
  it.effect('a watch that never pauses is read every two seconds', () =>
    Effect.gen(function* () {
      const m = yield* mounted({ watchSnapshot: false })
      yield* Deferred.succeed(m.answer, undefined)
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* m.reads, 1, 'the read at mount')
      for (let event = 0; event < 100; event++) {
        yield* Queue.offer(m.events, { kind: 'change' })
        yield* TestClock.adjust('100 millis')
      }
      yield* TestClock.adjust('1 minute')
      yield* Fiber.interrupt(m.answering)
      assert.strictEqual(yield* m.reads, 6, 'the read at mount, then one every 2 s for 10 s')
    }),
  )
})
