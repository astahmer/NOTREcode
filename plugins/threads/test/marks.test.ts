import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { threadsCounts, threadsFacts, threadsMark, threadsMarkAllRead } from '../src/facts-contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { ForeignThread } from '../src/contracts.ts'
import { threadsSee, threadsSeen } from '../src/seen-contracts.ts'
import { agent, alice, bob, createThread, database, send } from './harness.ts'

/** A reader's own marks on a thread (`threads.mark`), read back with the row's facts. */
describe("a reader's marks on a thread", () => {
  it.effect('pins, marks done and snoozes for the caller only; done holds until someone else posts', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'hello')
      const asAlice = withInvocation(alice)
      const factsOf = (as: typeof alice) =>
        kernel.invoke(threadsFacts, { threads: [thread.id] }).pipe(
          withInvocation(as),
          Effect.map(found => found.facts[0]),
        )
      // Far enough ahead that the snooze holds whenever the test runs.
      const later = Date.UTC(2100, 0, 1)
      assert.deepStrictEqual(yield* kernel.invoke(threadsMark, { thread: thread.id, pinned: true, done: true, snoozedUntil: later }).pipe(asAlice), {
        thread: thread.id,
        pinned: true,
        done: true,
        snoozedUntil: later,
      })
      assert.deepInclude(yield* factsOf(alice), { pinned: true, done: true, snoozedUntil: later })
      assert.deepInclude(yield* factsOf(bob), { pinned: false, done: false, snoozedUntil: null }, "bob's list is his own")
      // A field left out stays as it was.
      assert.deepInclude(yield* kernel.invoke(threadsMark, { thread: thread.id, snoozedUntil: null }).pipe(asAlice), {
        pinned: true,
        done: true,
        snoozedUntil: null,
      })
      // Alice posting keeps it done; someone else posting reopens it.
      yield* send(kernel, thread.id, 'one more note', alice)
      assert.isTrue((yield* factsOf(alice))?.done)
      yield* send(kernel, thread.id, 'an answer', agent)
      assert.isFalse((yield* factsOf(alice))?.done)
      // Mark unread: alice reads to the end, then asks for the thread unread again.
      yield* kernel.invoke(threadsSee, { thread: thread.id, seq: 99 }).pipe(asAlice)
      assert.isFalse((yield* factsOf(alice))?.unread)
      yield* kernel.invoke(threadsMark, { thread: thread.id, unread: true }).pipe(asAlice)
      assert.isTrue((yield* factsOf(alice))?.unread, 'the newest message from someone else is unread again')
    }).pipe(Effect.provide(database)),
  )

  it.effect("marks every unread thread of the caller's list read, in one project or all, and leaves other readers' places (owner 2026-12-19)", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const first = yield* createThread(kernel, { title: 'Fix login', project: '/work/app' })
      const second = yield* createThread(kernel, { title: 'Fix logout', project: '/work/app' })
      const elsewhere = yield* createThread(kernel, { title: 'Docs', project: '/work/docs' })
      const asAlice = withInvocation(alice)
      for (const thread of [first, second, elsewhere]) {
        yield* send(kernel, thread.id, 'hello')
        for (const reader of [alice, bob]) yield* kernel.invoke(threadsSee, { thread: thread.id, seq: 1 }).pipe(withInvocation(reader))
        yield* send(kernel, thread.id, 'an answer', agent)
      }
      const unreadOf = (as: typeof alice) =>
        kernel.invoke(threadsFacts, { threads: [first.id, second.id, elsewhere.id] }).pipe(
          withInvocation(as),
          Effect.map(found => found.facts.map(fact => fact.unread)),
        )
      assert.deepStrictEqual(yield* unreadOf(alice), [true, true, true])

      assert.deepStrictEqual(yield* kernel.invoke(threadsMarkAllRead, { project: '/work/app' }).pipe(asAlice), { marked: 2 })
      assert.deepStrictEqual(yield* unreadOf(alice), [false, false, true], 'only the project asked for')
      assert.deepStrictEqual(yield* unreadOf(bob), [true, true, true], "bob's places are his own")

      assert.deepStrictEqual(yield* kernel.invoke(threadsMarkAllRead, {}).pipe(asAlice), { marked: 1 })
      assert.strictEqual((yield* kernel.invoke(threadsCounts, {}).pipe(asAlice)).unread, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect("keeps a reader's marks on a thread another plugin vouched for, and on no other id this store does not hold (M74, D174)", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const shared = 'notre://z6MkHost/thread/t1'
      const asAlice = withInvocation(alice)
      const vouched = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(ForeignThread, shared))

      const unknown = yield* Effect.flip(kernel.invoke(threadsMark, { thread: shared, pinned: true }).pipe(asAlice))
      assert.strictEqual(unknown._tag, 'ThreadNotFound', 'an id nobody vouched for is not found')
      const other = yield* Effect.flip(vouched(kernel.invoke(threadsMark, { thread: 'notre://z6MkHost/thread/t2', pinned: true }).pipe(asAlice)))
      assert.strictEqual(other._tag, 'ThreadNotFound', 'vouching for one thread is not vouching for another')

      assert.deepInclude(yield* vouched(kernel.invoke(threadsMark, { thread: shared, pinned: true }).pipe(asAlice)), { thread: shared, pinned: true })
      assert.deepInclude(yield* vouched(kernel.invoke(threadsSee, { thread: shared, seq: 4 }).pipe(asAlice)), { thread: shared, seq: 4 })
      assert.strictEqual((yield* vouched(kernel.invoke(threadsSeen, { thread: shared }).pipe(asAlice))).seq, 4)
      const [facts] = (yield* kernel.invoke(threadsFacts, { threads: [shared] }).pipe(asAlice)).facts
      assert.strictEqual(facts?.pinned, true, 'the row facts read the pin kept under the shared id')
    }).pipe(Effect.provide(database)),
  )
})
