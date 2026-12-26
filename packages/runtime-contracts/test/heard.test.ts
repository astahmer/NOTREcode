import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, PubSub, Queue, Stream } from 'effect'
import { heardLatest, heardTogether } from '../src/heard.ts'

describe('heardLatest', () => {
  it.effect('hears what every source says from the step it is asked in, and keeps the newest', () =>
    Effect.gen(function* () {
      const [first, second] = [yield* PubSub.unbounded<number>(), yield* PubSub.unbounded<number>()]
      const heard = yield* heardLatest([Stream.fromPubSub(first), Stream.fromPubSub(second)])
      yield* PubSub.publish(second, 2)
      assert.strictEqual(yield* Queue.take(heard), 2)
      yield* PubSub.publish(first, 1)
      yield* PubSub.publish(first, 3)
      assert.strictEqual(yield* Queue.take(heard), 3)
    }),
  )

  it.effect('ends when every source has, and fails with the first that does', () =>
    Effect.gen(function* () {
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(Stream.runDrain(heardTogether([Stream.empty, Stream.succeed(undefined)])))))
      const error = yield* Effect.flip(Stream.runDrain(heardTogether([Stream.never, Stream.fail('refused')])))
      assert.strictEqual(error, 'refused')
    }),
  )

  it.effect('leaves its sources when its reader goes', () =>
    Effect.gen(function* () {
      let left = false
      const source = Stream.never.pipe(Stream.ensuring(Effect.sync(() => (left = true))))
      yield* Effect.scoped(heardLatest([source]))
      assert.isTrue(left)
    }),
  )
})
