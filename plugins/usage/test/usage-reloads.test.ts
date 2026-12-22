import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Queue, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { usageReloads } from '../src/ui/usage-model.ts'

const lifecycle = { event: { _tag: 'Lifecycle' } }
const step = { event: { _tag: 'Step' } }

describe('an open Usage page on a busy installation', () => {
  it.effect('reads usage again once per 30 s of run changes, and not at all while nothing changes', () =>
    Effect.gen(function* () {
      const watched = yield* Queue.unbounded<{ readonly event: { readonly _tag: string } }>()
      const reloads = yield* Ref.make(0)
      const fiber = yield* usageReloads(Stream.fromQueue(watched)).pipe(
        Stream.runForEach(() => Ref.update(reloads, count => count + 1)),
        Effect.forkChild,
      )
      yield* Effect.yieldNow

      for (let second = 0; second < 10; second++) {
        yield* Queue.offerAll(watched, [lifecycle, step])
        yield* TestClock.adjust('3 seconds')
      }
      assert.strictEqual(yield* Ref.get(reloads), 1, 'ten run changes three seconds apart are one reload')

      yield* TestClock.adjust('5 minutes')
      assert.strictEqual(yield* Ref.get(reloads), 1, 'a quiet installation is not read again')

      yield* Queue.offer(watched, lifecycle)
      yield* TestClock.adjust('30 seconds')
      assert.strictEqual(yield* Ref.get(reloads), 2, 'the next change is read')

      yield* Queue.offer(watched, step)
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(yield* Ref.get(reloads), 2, 'a step is no run change')
      yield* Fiber.interrupt(fiber)
    }),
  )
})
