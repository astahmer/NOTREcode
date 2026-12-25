import { assert, describe, it } from '@effect/vitest'
import { needsYouStatus, notificationsPanel, unreadStatus } from '@notrecode/inbox/ui-metadata'
import { rowCounts } from '@notrecode/inbox/ui/row-badge'
import { reviewCard } from '@notrecode/reviews/ui-metadata'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { accessRequestsPanel } from '@notrecode/web-auth/ui-metadata'
import { KernelClient } from '@notrecode/web-plugin/client'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Deferred, Effect, Fiber, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

/**
 * `inbox.changes` opens with no event: its first one is a change (`inbox.test.ts`, "names the kind of the changed row").
 * Each count that follows it took that first event for an opening snapshot, so a notice that arrived while the count was
 * being read for the first time stayed uncounted until the next one.
 */
const followers: ReadonlyArray<readonly [string, Stream.Stream<unknown, never, KernelClient>]> = [
  ['the Notifications panel’s count', queryAnswers(notificationsPanel.badge)],
  ['the unread status item', queryAnswers(unreadStatus.query)],
  ['the needs-you status item', queryAnswers(needsYouStatus.query)],
  ['a thread row’s count', rowCounts('t1')],
  ['the Review card', queryAnswers(reviewCard.query)],
  ['the access requests’ count', queryAnswers(accessRequestsPanel.badge)],
]

describe('a count that follows the inbox’s signal', () => {
  for (const [name, answers] of followers)
    it.effect(`${name} is read again for a change that arrives while it is first read`, () =>
      Effect.gen(function* () {
        const reads = yield* Ref.make(0)
        const answer = yield* Deferred.make<void>()
        const signals = yield* Queue.unbounded<Schema.Json>()
        const client = KernelClient.of({
          participant: { id: 'alice', kind: 'human' },
          invoke: () => Effect.die('a declared query reads by id'),
          invokeById: () => Ref.update(reads, count => count + 1).pipe(Effect.andThen(Deferred.await(answer)), Effect.as({ threads: [] })),
          stream: operation =>
            Stream.fromQueue(signals).pipe(Stream.mapEffect(signal => Schema.decodeUnknownEffect(operation.output)(signal).pipe(Effect.orDie))),
          generations: Stream.empty,
          status: Stream.empty,
          nextAttempt: Stream.empty,
          retryNow: Effect.void,
          protocol: Effect.succeed(2),
          backlog: Effect.succeed({ streams: 0, queued: 0 }),
        })
        const following = yield* answers.pipe(Stream.runDrain, Effect.provideService(KernelClient, client), Effect.forkChild)
        yield* TestClock.adjust('1 second')
        yield* Queue.offer(signals, {})
        yield* TestClock.adjust('1 second')
        yield* Deferred.succeed(answer, undefined)
        yield* TestClock.adjust('1 second')
        yield* Fiber.interrupt(following)
        assert.strictEqual(yield* Ref.get(reads), 2)
      }),
    )

  // The thread's cards are read again on their watches' news: the first review asked for in an open thread was dropped.
  it.effect('the Review card is read again for the first change after its thread opened', () =>
    Effect.gen(function* () {
      const news = yield* Stream.runCollect(ContextCards.changes(() => Stream.make({}), [reviewCard], 't1'))
      assert.deepStrictEqual(news, [{ card: 'reviews.review' }])
    }),
  )
})
