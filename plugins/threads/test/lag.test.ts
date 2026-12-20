import { assert, describe, it } from '@effect/vitest'
import { EventBus, EventBuses } from '@notrecode/events-bus'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Layer, Stream } from 'effect'
import { messagesWatch, threadsWatch } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { alice, createThread, database, send, seqs } from './harness.ts'

/** A bus that keeps three events per topic: any watcher that reads after more than three changes lags. */
const tinyBus = Layer.effect(EventBus, EventBuses.inProcess({ capacity: 3 }))

describe('slow watchers', () => {
  it.live('a messages.watch that lags past the bus capacity resumes from its seq: every message once, in order', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([threadsPlugin])
      const thread = yield* createThread(kernel)
      const pull = yield* Stream.toPull(kernel.stream(messagesWatch, { thread: thread.id }).pipe(Stream.provideService(CurrentInvocation, alice)))
      assert.deepStrictEqual((yield* pull).flatMap(seqs), [])
      // Sixty messages while the watcher reads nothing, then chatter in another thread: past the stream's read-ahead,
      // the three events the bus keeps are all the other thread's, so only the lag tells the watcher it missed some.
      const other = yield* createThread(kernel, { title: 'noise' })
      yield* Effect.forEach(
        Array.from({ length: 60 }, (_, n) => `m${n + 1}`),
        value => send(kernel, thread.id, value),
        { discard: true },
      )
      yield* Effect.forEach(
        Array.from({ length: 30 }, (_, n) => `n${n + 1}`),
        value => send(kernel, other.id, value),
        { discard: true },
      )
      const seen: Array<number> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads the stream in order until it caught up
      while (seen.length < 60) seen.push(...(yield* pull).flatMap(seqs))
      assert.deepStrictEqual(
        seen,
        Array.from({ length: 60 }, (_, n) => n + 1),
      )
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(database, tinyBus))),
  )

  it.live('a threads.watch on a bus that keeps three events still ends with every thread, never a gap', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([threadsPlugin])
      const pull = yield* Stream.toPull(kernel.stream(threadsWatch, {}).pipe(Stream.provideService(CurrentInvocation, alice)))
      assert.deepStrictEqual(
        (yield* pull).map(event => event._tag),
        ['Snapshot'],
      )
      const titles = Array.from({ length: 60 }, (_, n) => `t${n + 1}`)
      yield* Effect.forEach(titles, title => createThread(kernel, { title }), { discard: true })
      // Applying the events in order rebuilds the whole list: a lost change shows up as Gone and a snapshot, never as a gap.
      const list = new Map<string, string>()
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- applies the events in order until the list is complete
      while (list.size < titles.length) {
        for (const event of yield* pull) {
          if (event._tag === 'Snapshot') {
            list.clear()
            for (const thread of event.threads) list.set(thread.id, thread.title)
          }
          if (event._tag === 'Upserted') list.set(event.thread.id, event.thread.title)
        }
      }
      assert.deepStrictEqual([...list.values()].sort(), [...titles].sort())
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(Layer.merge(database, tinyBus))),
  )
})
