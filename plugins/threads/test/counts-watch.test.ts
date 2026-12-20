import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { Effect, Exit, Latch, Queue, Scope } from 'effect'
import { threadsCounts, threadsMark } from '../src/facts-contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { alice, bob, createThread, database, send, watchCounts } from './harness.ts'

/** `threads.countsWatch`: the list's counts pushed after each burst of changes, each viewer counted as themselves. */
describe('threads.countsWatch', () => {
  // 2026-12-20, scratch with 11 scripted turns: threads.counts was read 30 times in 5 idle minutes, every one the same
  // input, because the page read it again after each turn's steps.
  it.live("counts again after a burst for each viewer as themselves: one viewer's pin never reaches another", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'hello')
      const asAlice = yield* watchCounts(kernel, alice)
      const asBob = yield* watchCounts(kernel, bob)
      assert.deepStrictEqual([asAlice.first.all, asAlice.first.pinned], [1, 0])
      assert.deepStrictEqual([asBob.first.all, asBob.first.pinned], [1, 0])

      yield* kernel.invoke(threadsMark, { thread: thread.id, pinned: true }).pipe(withInvocation(alice))
      const pinned = yield* asAlice.next
      assert.deepStrictEqual([pinned.all, pinned.pinned], [1, 1], "alice's own pin is counted for her without another write")

      yield* createThread(kernel, { title: 'Second' })
      const aliceAfter = yield* asAlice.next
      const bobAfter = yield* asBob.next
      assert.deepStrictEqual([aliceAfter.all, aliceAfter.pinned], [2, 1])
      assert.deepStrictEqual([bobAfter.all, bobAfter.pinned], [2, 0], "bob's next count is his own: alice's pin is not in it")
    }).pipe(Effect.provide(database)),
  )
})

/** Counts every `threads.counts` call per caller; while `gate` is closed a count holds, as on live where one takes 4 to 95 s. */
const countingCounts = Effect.gen(function* () {
  const calls = new Map<string, number>()
  const gate = Latch.makeUnsafe(true)
  const started = yield* Queue.unbounded<number>()
  const plugin = definePlugin({
    id: 'fixture-counting-counts',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(threadsCounts).around({
        name: 'count-calls',
        wrap: next => input =>
          Effect.gen(function* () {
            const caller = JSON.stringify((yield* CurrentInvocation).participant)
            const call = (calls.get(caller) ?? 0) + 1
            calls.set(caller, call)
            yield* Queue.offer(started, call)
            yield* gate.await

            return yield* next(input)
          }),
      }),
    ]),
  })

  return { plugin, gate, started, callsOf: (as: Invocation) => calls.get(JSON.stringify(as.participant)) ?? 0 }
})

// oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- outlasts the watch's own 250 ms debounce on its live clock, so each write is a burst of its own
const afterSettle = Effect.sleep('400 millis')

describe('threads.countsWatch under slow counts', () => {
  it.live('runs one count at a time and folds the bursts that arrive meanwhile into one follow-up', () =>
    Effect.gen(function* () {
      const counting = yield* countingCounts
      const kernel = yield* makeKernelWithBus([threadsPlugin, counting.plugin])
      yield* createThread(kernel)
      const asAlice = yield* watchCounts(kernel, alice)
      assert.strictEqual(yield* Queue.take(counting.started), 1)
      yield* counting.gate.close
      yield* createThread(kernel, { title: 'Second' })
      assert.strictEqual(yield* Queue.take(counting.started), 2)

      // Two more bursts while the second count holds: they wait as one follow-up, not two.
      yield* afterSettle
      yield* createThread(kernel, { title: 'Third' })
      yield* afterSettle
      yield* createThread(kernel, { title: 'Fourth' })
      yield* afterSettle
      yield* counting.gate.open
      assert.strictEqual((yield* asAlice.next).all, 4)
      yield* afterSettle
      yield* createThread(kernel, { title: 'Fifth' })
      assert.strictEqual((yield* asAlice.next).all, 5)

      assert.strictEqual(counting.callsOf(alice), 4, 'the first count, the second, one follow-up for the two bursts during it, one for the fifth thread')
    }).pipe(Effect.provide(database)),
  )

  it.live('shares one count per caller and input, and counts afresh once every subscriber left', () =>
    Effect.gen(function* () {
      const counting = yield* countingCounts
      const kernel = yield* makeKernelWithBus([threadsPlugin, counting.plugin])
      yield* createThread(kernel)
      const aliceOnPhone = human('alice', { installation: 'phone' })
      const firstTab = yield* Scope.make()
      const secondTab = yield* Scope.make()

      const first = yield* watchCounts(kernel, alice).pipe(Scope.provide(firstTab))
      const second = yield* watchCounts(kernel, alice).pipe(Scope.provide(secondTab))
      const phone = yield* watchCounts(kernel, aliceOnPhone)
      assert.deepStrictEqual([first.first.all, second.first.all, phone.first.all], [1, 1, 1])
      assert.deepStrictEqual([counting.callsOf(alice), counting.callsOf(aliceOnPhone)], [1, 1], "the second tab reads the first tab's count")

      yield* createThread(kernel, { title: 'Second' })
      assert.deepStrictEqual([(yield* first.next).all, (yield* second.next).all, (yield* phone.next).all], [2, 2, 2])
      assert.deepStrictEqual([counting.callsOf(alice), counting.callsOf(aliceOnPhone)], [2, 2], 'one recount per caller, not per subscriber')

      yield* Scope.close(firstTab, Exit.void)
      yield* Scope.close(secondTab, Exit.void)
      yield* createThread(kernel, { title: 'Third' })
      yield* phone.next
      const reopened = yield* watchCounts(kernel, alice)
      assert.strictEqual(reopened.first.all, 3, 'a new subscriber gets a fresh count, not the last one shared')
      assert.strictEqual(counting.callsOf(alice), 3)
    }).pipe(Effect.provide(database)),
  )
})
