// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Queue, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { readPerWindow } from '../src/ui/read-per-window.ts'

/** A thread's usage, route and changes are read again after its messages: not for a page nobody looks at. */

/** Lets every fiber that can run do so, at the same clock time. */
const atOnce = Effect.repeat(Effect.yieldNow, { times: 50 })

const page = (state: 'hidden' | 'visible') =>
  Effect.sync(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  })

describe('the reads a busy source asks for on a hidden page', () => {
  for (const late of [false, true])
    it.effect(`a minute of changes asks for none, and the page shown again asks at once${late ? ', also for a late read' : ''}`, () =>
      Effect.gen(function* () {
        const changes = yield* Queue.unbounded<void>()
        const reads = yield* Ref.make(0)
        yield* Stream.fromQueue(changes).pipe(
          readPerWindow({ late }),
          Stream.runForEach(() => Ref.update(reads, count => count + 1)),
          Effect.forkChild,
        )
        yield* page('hidden')
        yield* Effect.repeat(Queue.offer(changes, undefined).pipe(Effect.andThen(TestClock.adjust('1 second'))), { times: 59 })
        assert.strictEqual(yield* Ref.get(reads), 0)
        yield* page('visible')
        yield* atOnce
        assert.strictEqual(yield* Ref.get(reads), 1)
        yield* TestClock.adjust('1 minute')
        assert.strictEqual(yield* Ref.get(reads), late ? 2 : 1, 'one read answers the whole minute')
      }).pipe(Effect.ensuring(page('visible'))),
    )
})
