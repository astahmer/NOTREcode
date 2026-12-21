import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Fiber, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { bellChanges } from '../src/ui/bell.ts'

/**
 * The bell re-read `inbox.counts` on every inbox event, at once, while the Notifications badge read it 150 ms after the
 * burst: two calls per burst on an idle page (scratch recording, 2026-12-20: 25 `inbox.counts` in 5 min). The bell now
 * settles its `inbox.changes` signal, one change per burst, in step with the badge so the transport shares their read.
 */

const feedClient = (events: Queue.Queue<object>) =>
  KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: () => Effect.die('the bell only follows inbox.changes'),
    invokeById: () => Effect.die('the bell only follows inbox.changes'),
    stream: operation => Stream.fromQueue(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie))),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

describe('the bell', () => {
  it.effect('reads again once per burst of inbox changes, not once per change', () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<object>()
      const changes = yield* Ref.make(0)
      const following = yield* bellChanges.pipe(
        Stream.runForEach(() => Ref.update(changes, count => count + 1)),
        Effect.provideService(KernelClient, feedClient(events)),
        Effect.forkChild,
      )
      yield* Queue.offerAll(events, [{}, {}, {}])
      yield* TestClock.adjust('50 millis')
      yield* Queue.offer(events, {})
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* Ref.get(changes), 1, 'changes 50 ms apart are one burst')

      yield* Queue.offerAll(events, [{}, {}])
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* Ref.get(changes), 2)
      yield* Fiber.interrupt(following)
    }),
  )
})
