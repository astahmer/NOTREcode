import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Fiber, Queue, Ref } from 'effect'
import { messagesList } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { database } from './harness.ts'

/** One read the held implementation started: the thread it reads and the gate that lets it answer. */
interface HeldRead {
  readonly thread: string
  readonly release: Deferred.Deferred<void>
}

/** An implementation in place of SQLite's that holds every page until the test releases it, counting the reads at once. */
const heldPages = Effect.gen(function* () {
  const active = yield* Ref.make(0)
  const peak = yield* Ref.make(0)
  const started = yield* Queue.unbounded<HeldRead>()
  const plugin = definePlugin({
    id: 'held-pages',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).impl({
        name: 'held',
        overrides: ['sqlite'],
        run: input =>
          Effect.gen(function* () {
            const now = yield* Ref.updateAndGet(active, count => count + 1)
            yield* Ref.update(peak, highest => Math.max(highest, now))
            const release = yield* Deferred.make<void>()
            yield* Queue.offer(started, { thread: input.thread, release })
            yield* Deferred.await(release)
            yield* Ref.update(active, count => count - 1)

            return { messages: [], next: null }
          }),
      }),
    ]),
  })

  return { plugin, peak, started }
})

/** Lets every forked read run until it waits on the implementation or on a permit. */
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })

describe('messages.list', () => {
  it.layer(database)(it => {
    it.effect('reads at most four pages at once, so a burst of 1 MB pages never holds them all in memory together', () =>
      Effect.gen(function* () {
        const held = yield* heldPages
        const kernel = yield* makeKernelWithBus([threadsPlugin, held.plugin])
        const burst = yield* Effect.forkScoped(
          Effect.forEach(['a', 'b', 'c', 'd', 'e', 'f'], thread => kernel.invoke(messagesList, { thread }), { concurrency: 'unbounded' }),
        )
        for (const _read of [1, 2, 3, 4, 5, 6]) yield* Deferred.succeed((yield* Queue.take(held.started)).release, undefined)
        assert.lengthOf(yield* Fiber.join(burst), 6, 'every read still answers')
        assert.strictEqual(yield* Ref.get(held.peak), 4)
      }),
    )

    it.effect("serves another thread's first page before the rest of a burst queued on one thread", () =>
      Effect.gen(function* () {
        const held = yield* heldPages
        const kernel = yield* makeKernelWithBus([threadsPlugin, held.plugin])
        const burst = yield* Effect.forkScoped(
          Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], cursor => kernel.invoke(messagesList, { thread: 'busy', cursor }), { concurrency: 'unbounded' }),
        )
        const running = [yield* Queue.take(held.started), yield* Queue.take(held.started), yield* Queue.take(held.started), yield* Queue.take(held.started)]
        yield* settle
        const quiet = yield* Effect.forkScoped(kernel.invoke(messagesList, { thread: 'quiet' }))
        yield* settle
        const next = []
        for (const done of running.slice(0, 2)) {
          yield* Deferred.succeed(done.release, undefined)
          next.push(yield* Queue.take(held.started))
        }
        assert.include(
          next.map(read => read.thread),
          'quiet',
          'the quiet thread got one of the next two permits',
        )
        for (const read of [...running.slice(2), ...next]) yield* Deferred.succeed(read.release, undefined)
        for (const _read of [1, 2, 3]) yield* Deferred.succeed((yield* Queue.take(held.started)).release, undefined)
        yield* Fiber.join(quiet)
        assert.lengthOf(yield* Fiber.join(burst), 8)
      }),
    )
  })
})
