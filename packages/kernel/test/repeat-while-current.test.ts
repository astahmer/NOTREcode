import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Queue, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { repeatWhileCurrent } from '../src/repeat-while-current.ts'

const setup = Effect.gen(function* () {
  const replaced = yield* Deferred.make<void>()
  const passes = yield* Ref.make(0)

  return { handle: { retired: Deferred.await(replaced) }, replace: Deferred.succeed(replaced, undefined), passes, pass: Ref.update(passes, count => count + 1) }
})

describe('repeatWhileCurrent', () => {
  it.effect('waitFirst puts a wait before the first pass, and a generation replaced during that wait makes none', () =>
    Effect.gen(function* () {
      const kept = yield* setup
      const dropped = yield* setup
      yield* Effect.forkChild(kept.pass.pipe(repeatWhileCurrent(kept.handle, '1 minute', { waitFirst: true })))
      const ended = yield* Effect.forkChild(dropped.pass.pipe(repeatWhileCurrent(dropped.handle, '1 minute', { waitFirst: true })))
      yield* TestClock.adjust('30 seconds')
      assert.strictEqual(yield* Ref.get(kept.passes), 0)
      yield* dropped.replace
      yield* Fiber.join(ended)
      yield* TestClock.adjust('90 seconds')
      assert.strictEqual(yield* Ref.get(kept.passes), 2)
      assert.strictEqual(yield* Ref.get(dropped.passes), 0)
    }),
  )

  it.effect('a wait can be an effect: each poke makes one pass', () =>
    Effect.gen(function* () {
      const { handle, replace } = yield* setup
      const pokes = yield* Queue.unbounded<void>()
      const passed = yield* Queue.unbounded<void>()
      const loop = yield* Effect.forkChild(Queue.offer(passed, undefined).pipe(repeatWhileCurrent(handle, Queue.take(pokes))))
      yield* Queue.take(passed)
      yield* Queue.offer(pokes, undefined)
      yield* Queue.take(passed)
      yield* replace
      yield* Fiber.join(loop)
      assert.strictEqual(yield* Queue.size(passed), 0)
    }),
  )

  it.effect('a pass under way when its generation is replaced finishes, and is the last', () =>
    Effect.gen(function* () {
      const { handle, pass, passes, replace } = yield* setup
      const started = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const slow = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish)), Effect.andThen(pass))
      const loop = yield* Effect.forkChild(slow.pipe(repeatWhileCurrent(handle, '1 minute')))
      yield* Deferred.await(started)
      yield* replace
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(loop)
      assert.strictEqual(yield* Ref.get(passes), 1)
    }),
  )
})
