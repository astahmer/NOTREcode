import { assert, describe, it } from '@effect/vitest'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Fiber, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { rowCounts } from '../src/ui/row-badge.ts'

/**
 * One untouched minute of a page (recording, 2026-12-25) read the thread list's counts 63 times for 22 turns: a row's
 * badge is mounted anew when its thread is opened or picked, and each mount read the whole list's counts for itself.
 */

/** One step of the page: everything that can run does, a second goes by, and what that woke runs too. */
const atOnce = Effect.repeat(Effect.yieldNow, { times: 50 })
const second = atOnce.pipe(Effect.andThen(TestClock.adjust('1 second')), Effect.andThen(atOnce))

const list = Effect.gen(function* () {
  const reads = yield* Ref.make(0)
  const events = yield* Queue.unbounded<Schema.Json>()
  const client = KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: () => Effect.die('the counts are read by id'),
    invokeById: () =>
      Ref.updateAndGet(reads, count => count + 1).pipe(Effect.map(unread => ({ threads: [{ thread: 't1', unread, waiting: 0, readable: 0 }] }))),
    stream: operation => Stream.fromQueue(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie))),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })
  /** A badge on the page: what it last showed, until it is taken away. The shell hands each its own copy of the client. */
  const badge = (thread: string) =>
    Effect.gen(function* () {
      const shown = yield* Ref.make<number | undefined>(undefined)
      const following = yield* rowCounts(thread).pipe(
        Stream.runForEach(message => (message._tag === 'Received' ? Ref.set(shown, message.badge.unread) : Effect.void)),
        Effect.provideService(KernelClient, KernelClient.of(Connection.derived({ base: client, derived: { ...client } }))),
        Effect.forkChild,
      )
      yield* second

      return { shown: Ref.get(shown), gone: Fiber.interrupt(following) }
    })

  return { reads: Ref.get(reads), badge, change: Queue.offer(events, {}).pipe(Effect.andThen(second)) }
})

describe("the thread list's unread counts", () => {
  it.effect('a badge mounted anew, or later, shows the last counts without a read, and a change is one read for all', () =>
    Effect.gen(function* () {
      const page = yield* list
      const first = yield* page.badge('t1')
      const other = yield* page.badge('t2')
      assert.deepStrictEqual([yield* first.shown, yield* other.shown], [1, 0])
      assert.strictEqual(yield* page.reads, 1, 'two rows, one read')
      yield* first.gone
      const again = yield* page.badge('t1')
      assert.strictEqual(yield* again.shown, 1)
      assert.strictEqual(yield* page.reads, 1, 'mounted anew, it asks nothing')
      yield* page.change
      assert.strictEqual(yield* again.shown, 2)
      assert.strictEqual(yield* page.reads, 2, 'a change is one read')
      yield* again.gone
      yield* other.gone
    }),
  )

  it.effect('the only row mounted anew asks nothing, and a list closed for a while reads afresh', () =>
    Effect.gen(function* () {
      const page = yield* list
      yield* (yield* page.badge('t1')).gone
      const moved = yield* page.badge('t1')
      assert.deepStrictEqual([yield* moved.shown, yield* page.reads], [1, 1])
      yield* moved.gone
      yield* atOnce
      yield* TestClock.adjust('10 seconds')
      yield* atOnce
      const later = yield* page.badge('t1')
      assert.deepStrictEqual([yield* later.shown, yield* page.reads], [2, 2], 'never an old count')
      yield* later.gone
    }),
  )
})
