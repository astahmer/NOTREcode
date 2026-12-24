// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Queue, Ref, Schema, Stream, SubscriptionRef } from 'effect'
import { TestClock } from 'effect/testing'
import { OperationDenied, resolutionError, type ResolutionError } from '@notrecode/kernel/errors'
import { Disconnected } from '@notrecode/transport/client'
import { bindWhenShared, type PresenceGateClient } from '../src/ui/composer-presence.ts'

const alone = { watchers: [{ participant: 'alice', kind: 'human', name: 'Alice', stale: false }] }

describe('bindWhenShared', () => {
  it.effect('asks the server nothing while the person stays alone in the thread', () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0)
      const follows = yield* Ref.make(0)
      const views = yield* Queue.unbounded<typeof alone>()
      yield* Queue.offer(views, alone)
      const client: PresenceGateClient = {
        participant: { id: 'alice', kind: 'human' },
        generations: Stream.never,
        invoke: () => Effect.die('the gate only reads presence'),
        invokeById: () => Ref.update(reads, count => count + 1).pipe(Effect.as(alone)),
        stream: operation =>
          Stream.unwrap(Ref.update(follows, count => count + 1).pipe(Effect.as(Stream.fromQueue(views)))).pipe(
            Stream.mapEffect(view => Schema.decodeUnknownEffect(operation.output)(view).pipe(Effect.orDie)),
          ),
      }
      const gate = yield* Effect.forkChild(
        bindWhenShared({
          client,
          threadId: 'thread:one',
          field: document.createElement('textarea'),
          report: { text: () => undefined },
        }),
      )
      yield* TestClock.adjust('10 minutes')

      assert.strictEqual(yield* Ref.get(reads), 0, 'no presence.list read while idle')
      assert.strictEqual(yield* Ref.get(follows), 1, 'one presence.changed subscription')
      yield* Fiber.interrupt(gate)
    }),
  )

  it.effect('on a thread another installation hosts, this page finds itself under the key that installation names it by', () =>
    Effect.gen(function* () {
      // PR #82 review 2, point 3 (M79): the host's presence names Bob `["<his installation>","<his id>"]`, never his bare id,
      // and says so in `you`; his page knows only his bare id.
      const bobKey = JSON.stringify(['did:key:zInstallationB', 'did:key:zBob'])
      const together = {
        you: bobKey,
        watchers: [
          { participant: 'alice', kind: 'human', name: 'Alice', stale: false },
          { participant: bobKey, kind: 'peer', name: 'Bob', stale: false },
        ],
      }
      const opened = yield* Deferred.make<void>()
      const client: PresenceGateClient = {
        participant: { id: 'did:key:zBob', kind: 'human' },
        generations: Stream.never,
        invoke: () => Deferred.succeed(opened, undefined).pipe(Effect.andThen(Effect.never)),
        invokeById: () => Effect.die('the gate follows presence'),
        stream: operation => Stream.make(together).pipe(Stream.mapEffect(view => Schema.decodeUnknownEffect(operation.output)(view).pipe(Effect.orDie))),
      }
      const gate = yield* Effect.forkChild(
        bindWhenShared({
          client,
          threadId: 'notre://did:key:zInstallationA/thread/t1',
          field: document.createElement('textarea'),
          report: { text: () => undefined },
        }),
      )

      // Two people watch, Bob among them: his field opens the shared draft (before the fix, it never did).
      yield* Deferred.await(opened)
      yield* Fiber.interrupt(gate)
    }),
  )
})

const generation = (id: number) => ({
  id,
  identity: `generation-${String(id)}`,
  plugins: [],
  changes: { added: [], removed: [], changed: [] },
  diagnostics: [],
})
const presenceMissing = resolutionError({
  operationId: 'presence.changed',
  kind: 'UnknownOperation',
  involved: [],
  message: 'presence.changed is not registered in this generation',
})
/** What a served page hears of a plugin that is off: the exposure refuses an operation it does not know. */
const presenceNotExposed = new OperationDenied({
  operationId: 'presence.changed',
  by: 'transport',
  reason: 'presence.changed is not exposed by this server',
  hint: '',
})
const connectionLost = new Disconnected({ message: 'the socket closed' })

/** A page whose `presence.changed` answers `failure` until a later generation registers it, counting each follow. */
const gateClient = Effect.fn('gate client')(function* (failure: ResolutionError | OperationDenied | Disconnected) {
  const follows = yield* Ref.make(0)
  const generations = yield* SubscriptionRef.make(generation(1))
  const served = yield* Ref.make(false)
  const client: PresenceGateClient = {
    participant: { id: 'alice', kind: 'human' },
    generations: SubscriptionRef.changes(generations),
    invoke: () => Effect.die('the gate only reads presence'),
    invokeById: () => Effect.die('the gate only follows presence'),
    stream: operation =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* Ref.update(follows, count => count + 1)
          const isServed = yield* Ref.get(served)

          return isServed ? Stream.concat(Stream.make(alone), Stream.never) : Stream.fail(failure)
        }),
      ).pipe(Stream.mapEffect(view => Schema.decodeUnknownEffect(operation.output)(view).pipe(Effect.orDie))),
  }
  const gate = yield* Effect.forkChild(
    bindWhenShared({ client, threadId: 'thread:one', field: document.createElement('textarea'), report: { text: () => undefined } }),
  )
  const registerPresence = Effect.gen(function* () {
    yield* Ref.set(served, true)
    yield* SubscriptionRef.set(generations, generation(2))
  })

  return { follows, gate, registerPresence }
})

describe('bindWhenShared without presence', () => {
  it.effect('follows once and then waits, sending nothing while the clock moves', () =>
    Effect.gen(function* () {
      const page = yield* gateClient(presenceMissing)
      yield* TestClock.adjust('60 seconds')

      assert.strictEqual(yield* Ref.get(page.follows), 1, 'one presence.changed call, then none')
      yield* Fiber.interrupt(page.gate)
    }),
  )

  it.effect('a served page with presence off follows once too, and again once a new generation registers it', () =>
    Effect.gen(function* () {
      const page = yield* gateClient(presenceNotExposed)
      yield* TestClock.adjust('60 seconds')
      assert.strictEqual(yield* Ref.get(page.follows), 1, 'one refused presence.changed call, then none')
      yield* page.registerPresence
      yield* TestClock.adjust('1 second')

      assert.strictEqual(yield* Ref.get(page.follows), 2, 'the new generation subscribes once more')
      yield* Fiber.interrupt(page.gate)
    }),
  )

  it.effect('follows again once a new plugin generation registers presence', () =>
    Effect.gen(function* () {
      const page = yield* gateClient(presenceMissing)
      yield* TestClock.adjust('60 seconds')
      yield* page.registerPresence
      yield* TestClock.adjust('1 second')

      assert.strictEqual(yield* Ref.get(page.follows), 2, 'the new generation subscribes once more')
      yield* Fiber.interrupt(page.gate)
    }),
  )

  it.effect('keeps retrying every 5 s after a dropped connection', () =>
    Effect.gen(function* () {
      const page = yield* gateClient(connectionLost)
      yield* TestClock.adjust('60 seconds')

      assert.strictEqual(yield* Ref.get(page.follows), 13, 'the first follow and one every 5 s')
      yield* Fiber.interrupt(page.gate)
    }),
  )
})
