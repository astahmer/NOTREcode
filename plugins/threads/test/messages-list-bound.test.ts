import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Fiber, Queue, Ref } from 'effect'
import { messagesList } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { database } from './harness.ts'

/** An implementation in place of SQLite's that holds every page until the test releases them, counting the reads at once. */
const heldPages = Effect.gen(function* () {
  const active = yield* Ref.make(0)
  const peak = yield* Ref.make(0)
  const started = yield* Queue.unbounded<string>()
  const release = yield* Deferred.make<void>()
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
            yield* Queue.offer(started, input.thread)
            yield* Deferred.await(release)
            yield* Ref.update(active, count => count - 1)

            return { messages: [], next: null }
          }),
      }),
    ]),
  })

  return { plugin, peak, started, release }
})

describe('messages.list', () => {
  it.layer(database)(it => {
    it.effect('reads at most four pages at once, so a burst of 1 MB pages never holds them all in memory together', () =>
      Effect.gen(function* () {
        const held = yield* heldPages
        const kernel = yield* makeKernelWithBus([threadsPlugin, held.plugin])
        const burst = yield* Effect.forkScoped(
          Effect.forEach(['a', 'b', 'c', 'd', 'e', 'f'], thread => kernel.invoke(messagesList, { thread }), { concurrency: 'unbounded' }),
        )
        for (const _read of [1, 2, 3, 4]) yield* Queue.take(held.started)
        yield* Deferred.succeed(held.release, undefined)
        assert.lengthOf(yield* Fiber.join(burst), 6, 'every read still answers')
        assert.strictEqual(yield* Ref.get(held.peak), 4)
      }),
    )
  })
})
