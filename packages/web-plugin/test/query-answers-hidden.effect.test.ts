// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { ConnectionStatus } from '@notrecode/transport/client'
import { Effect, Fiber, Latch, Queue, Ref, Schema, Stream, SubscriptionRef } from 'effect'
import { TestClock } from 'effect/testing'
import { KernelClient } from '../src/client.ts'
import { queryAnswers } from '../src/query-answers.ts'

/**
 * Every open page read its counts again on each event, looked at or not (page recording, 2026-12-25: 517 calls in one
 * untouched minute). A hidden page asks for nothing; shown again, it reads each count once, at once.
 */

/** Lets every fiber that can run do so, at the same clock time. */
const atOnce = Effect.repeat(Effect.yieldNow, { times: 50 })

const page = (state: 'hidden' | 'visible') =>
  Effect.sync(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  })

/** One step of the page: everything that can run does, a second goes by, and what that woke runs too. */
const second = atOnce.pipe(Effect.andThen(TestClock.adjust('1 second')), Effect.andThen(atOnce))

/** A count on the page. Its reads answer at once, or once `answers` opens when `slow`. */
const follow = Effect.fn(function* (options: { readonly slow: boolean }) {
  const answers = yield* Latch.make(!options.slow)
  const reads = yield* Ref.make(0)
  const events = yield* Queue.unbounded<Schema.Json>()
  const status = yield* SubscriptionRef.make<ConnectionStatus>('connected')
  const client = KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: () => Effect.die('a declared query reads by id'),
    invokeById: () => Ref.updateAndGet(reads, count => count + 1).pipe(Effect.tap(() => answers.await)),
    stream: operation => Stream.fromQueue(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie))),
    generations: Stream.empty,
    status: SubscriptionRef.changes(status),
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })
  const answering = yield* queryAnswers({ operation: 'inbox.counts', watch: 'inbox.changes', watchSnapshot: false }).pipe(
    Stream.runDrain,
    Effect.provideService(KernelClient, client),
    Effect.forkChild,
  )
  yield* second

  return { reads: Ref.get(reads), change: Queue.offer(events, {}).pipe(Effect.andThen(second)), status, answers, answering }
})
const followed = follow({ slow: false })

describe('queryAnswers on a hidden page', () => {
  it.effect('a minute of changes reads nothing, and the page shown again reads once without a wait', () =>
    Effect.gen(function* () {
      const count = yield* followed
      yield* page('hidden')
      yield* Effect.repeat(count.change, { times: 59 })
      assert.strictEqual(yield* count.reads, 1, 'the read at mount alone')
      yield* page('visible')
      yield* atOnce
      assert.strictEqual(yield* count.reads, 2, 'at once, one read for the whole minute')
      yield* TestClock.adjust('10 seconds')
      assert.strictEqual(yield* count.reads, 2)
      yield* count.change
      assert.strictEqual(yield* count.reads, 3, 'and each change is read again as before')
      yield* Fiber.interrupt(count.answering)
    }).pipe(Effect.ensuring(page('visible'))),
  )

  it.effect('a page hidden while nothing changed reads nothing when it is back', () =>
    Effect.gen(function* () {
      const count = yield* followed
      yield* page('hidden')
      yield* TestClock.adjust('1 minute')
      yield* page('visible')
      yield* TestClock.adjust('10 seconds')
      assert.strictEqual(yield* count.reads, 1)
      yield* Fiber.interrupt(count.answering)
    }).pipe(Effect.ensuring(page('visible'))),
  )

  it.effect('a server that restarted behind a hidden page is asked once the page is shown', () =>
    Effect.gen(function* () {
      const count = yield* followed
      yield* page('hidden')
      yield* SubscriptionRef.set(count.status, 'reconnecting')
      yield* TestClock.adjust('1 second')
      yield* SubscriptionRef.set(count.status, 'connected')
      yield* TestClock.adjust('10 seconds')
      assert.strictEqual(yield* count.reads, 1)
      yield* page('visible')
      yield* atOnce
      assert.strictEqual(yield* count.reads, 2)
      yield* Fiber.interrupt(count.answering)
    }).pipe(Effect.ensuring(page('visible'))),
  )

  it.effect('a change that came while the first answer was on its way is read once the page is shown', () =>
    Effect.gen(function* () {
      const count = yield* follow({ slow: true })
      yield* page('hidden')
      yield* count.change
      yield* count.answers.open
      yield* second
      assert.strictEqual(yield* count.reads, 1)
      yield* page('visible')
      yield* atOnce
      assert.strictEqual(yield* count.reads, 2)
      yield* Fiber.interrupt(count.answering)
    }).pipe(Effect.ensuring(page('visible'))),
  )

  it.effect('a page opened in the background still reads its first answer', () =>
    Effect.gen(function* () {
      yield* page('hidden')
      const count = yield* followed
      assert.strictEqual(yield* count.reads, 1)
      yield* Fiber.interrupt(count.answering)
    }).pipe(Effect.ensuring(page('visible'))),
  )
})
