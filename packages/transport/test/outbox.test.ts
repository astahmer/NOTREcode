import { assert, describe, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { framesOf } from '../src/frames.ts'
import { makeOutbox } from '../src/outbox.ts'

const window = Duration.millis(50)

const recorded = (options: { readonly window: Duration.Duration }) =>
  Effect.gen(function* () {
    const messages: Array<ReadonlyArray<string>> = []
    const outbox = yield* makeOutbox({ window: options.window, write: message => Effect.sync(() => void messages.push(framesOf(message))) })

    return { ...outbox, messages }
  })

describe('the outgoing frames of one connection', () => {
  it.effect('the first element goes at once, and those that follow within the window travel as one message', () =>
    Effect.gen(function* () {
      const outbox = yield* recorded({ window })
      yield* outbox.join('1')
      yield* outbox.join('2')
      yield* outbox.join('3')
      assert.deepStrictEqual(outbox.messages, [['1']])
      yield* TestClock.adjust(window)
      assert.deepStrictEqual(outbox.messages, [['1'], ['2', '3']])
      // Still busy: the window after a joined message joins too.
      yield* outbox.join('4')
      assert.strictEqual(outbox.messages.length, 2)
      yield* TestClock.adjust(window)
      assert.deepStrictEqual(outbox.messages.at(-1), ['4'])
      // A window with nothing in it ends the wait.
      yield* TestClock.adjust(window)
      yield* outbox.join('5')
      assert.deepStrictEqual(outbox.messages.at(-1), ['5'])
    }),
  )

  it.effect('an answer never waits, and keeps its place behind the elements that did', () =>
    Effect.gen(function* () {
      const outbox = yield* recorded({ window })
      yield* outbox.join('1')
      yield* outbox.join('2')
      yield* outbox.send('done')
      assert.deepStrictEqual(outbox.messages, [['1'], ['2', 'done']])
      yield* TestClock.adjust(window)
      assert.strictEqual(outbox.messages.length, 2, 'the window finds nothing left to send')
    }),
  )

  it.effect('a full message is sent without waiting for the window, and a large frame travels alone', () =>
    Effect.gen(function* () {
      const outbox = yield* recorded({ window })
      const large = 'x'.repeat(40 * 1024)
      yield* outbox.join('1')
      yield* outbox.join(large)
      assert.strictEqual(outbox.messages.length, 1)
      yield* outbox.join(large)
      // Never one message of both: a relay refuses a message too large, and each of them alone passes.
      assert.deepStrictEqual(outbox.messages, [['1'], [large], [large]])
      yield* outbox.join('2')
      yield* outbox.send(large + large)
      assert.deepStrictEqual(outbox.messages.slice(3), [['2'], [large + large]])
    }),
  )

  it.effect('a window of zero sends every element as its own message', () =>
    Effect.gen(function* () {
      const outbox = yield* recorded({ window: Duration.zero })
      yield* outbox.join('1')
      yield* outbox.join('2')
      assert.deepStrictEqual(outbox.messages, [['1'], ['2']])
    }),
  )

  it.effect('a request cancelled while its message is being written does not take the other streams’ frames along', () =>
    Effect.gen(function* () {
      const messages: Array<ReadonlyArray<string>> = []
      const [started, room] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const outbox = yield* makeOutbox({
        window,
        write: message =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(room)),
            Effect.andThen(Effect.sync(() => void messages.push(framesOf(message)))),
          ),
      })
      const cancelled = yield* Effect.forkScoped(outbox.join('1'))
      yield* Deferred.await(started)
      yield* outbox.join('2')
      yield* Fiber.interrupt(cancelled)
      yield* Deferred.succeed(room, undefined)
      yield* TestClock.adjust(window)
      assert.deepStrictEqual(messages, [['1'], ['2']])
    }),
  )
})
