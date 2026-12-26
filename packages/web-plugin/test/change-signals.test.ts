import { assert, describe, it } from '@effect/vitest'
import { type GenerationInfo } from '@notrecode/kernel/kernel-service'
import { KernelClient } from '../src/client.ts'
import { Clock, Effect, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { changeEvents, changeSignals } from '../src/change-signals.ts'

/** A page connection whose `accounts.watch` sends what `events` holds; every other watch is off. */
const clientOf = (events: Queue.Dequeue<Schema.Json>, generations: KernelClient['Service']['generations'] = Stream.empty) =>
  KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: () => Effect.die('nothing is read here'),
    invokeById: () => Effect.die('nothing is read here'),
    stream: operation =>
      operation.id === 'accounts.watch'
        ? Stream.fromQueue(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie)))
        : Stream.never,
    generations,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

describe('changeSignals', () => {
  it.effect('signals every two seconds while changes never pause', () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<Schema.Json>()
      const signals: Array<number> = []
      yield* changeSignals({ watch: ['accounts.watch'] }).pipe(
        Stream.runForEach(() => Effect.map(Clock.currentTimeMillis, at => signals.push(at))),
        Effect.provideService(KernelClient, clientOf(events)),
        Effect.forkScoped,
      )
      // The followed watch opens before the first change.
      yield* TestClock.adjust('1 second')
      for (let change = 0; change < 100; change++) {
        yield* Queue.offer(events, {})
        // A change passes several streams: each arrives before the clock moves on.
        yield* Effect.repeat(TestClock.adjust(0), { times: 20 })
        yield* TestClock.adjust('100 millis')
      }
      assert.deepStrictEqual(signals, [3000, 5000, 7000, 9000, 11_000])
    }),
  )

  it.effect('a view that asks for it hears that the plugins were replaced, and nothing for the ones it opened on', () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<Schema.Json>()
      const generations = yield* Queue.unbounded<GenerationInfo>()
      const heard = { asked: 0, other: 0 }
      const follow = (name: keyof typeof heard, reloads: boolean, from: typeof generations) =>
        changeEvents({ watch: ['accounts.watch'], reloads }).pipe(
          Stream.runForEach(() => Effect.sync(() => (heard[name] += 1))),
          Effect.provideService(KernelClient, clientOf(events, Stream.fromQueue(from))),
          Effect.forkScoped,
        )
      yield* follow('asked', true, generations)
      const unused = yield* Queue.unbounded<GenerationInfo>()
      yield* follow('other', false, unused)
      const next = (id: number) =>
        Effect.andThen(
          Effect.forEach([generations, unused], queue =>
            Queue.offer(queue, { id, identity: `g${String(id)}`, plugins: [], changes: { added: [], removed: [], changed: [] }, diagnostics: [] }),
          ),
          // Twice: the event takes a few steps to arrive before its pause starts.
          Effect.andThen(TestClock.adjust('1 second'), TestClock.adjust('1 second')),
        )
      yield* next(1)
      assert.deepStrictEqual(heard, { asked: 0, other: 0 }, 'the first one is what the page opened on')
      yield* next(2)
      assert.deepStrictEqual(heard, { asked: 1, other: 0 })
    }),
  )
})
