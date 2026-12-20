import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Fiber, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { InboxEvent } from '../src/contracts.ts'
import { settledInbox } from '../src/ui/inbox-feed.ts'

/**
 * The bell re-read `inbox.counts` on every `inbox.watch` event, at once, while the Notifications badge read it 150 ms after
 * the burst: two calls per burst on an idle page (scratch recording, 2026-12-20: 25 `inbox.counts` in 5 min). The bell now
 * follows the settled feed, one change per burst, in step with the badge so the transport shares their read.
 */

const feedClient = (events: Queue.Queue<InboxEvent>) =>
  KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: () => Effect.die('the feed only follows inbox.watch'),
    invokeById: () => Effect.die('the feed only follows inbox.watch'),
    stream: operation => Stream.fromQueue(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie))),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const removed = (id: string, cursor: number): InboxEvent => ({ _tag: 'Removed', id, cursor })

describe('settledInbox', () => {
  it.effect('answers one change per burst of inbox events, not one per event', () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<InboxEvent>()
      const changes = yield* Ref.make(0)
      const following = yield* settledInbox.pipe(
        Stream.runForEach(() => Ref.update(changes, count => count + 1)),
        Effect.provideService(KernelClient, feedClient(events)),
        Effect.forkChild,
      )
      yield* Queue.offerAll(events, [{ _tag: 'Snapshot', items: [], cursor: 1 }, removed('a', 2), removed('b', 3)])
      yield* TestClock.adjust('50 millis')
      yield* Queue.offer(events, removed('c', 4))
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* Ref.get(changes), 1, 'a snapshot and its follow-up rows are one burst')

      yield* Queue.offerAll(events, [removed('d', 5), removed('e', 6)])
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* Ref.get(changes), 2)
      yield* Fiber.interrupt(following)
    }),
  )
})
