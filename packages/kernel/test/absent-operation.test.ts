import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Ref, Schema, Stream } from 'effect'
import { contribute } from '../src/contribution.ts'
import { AbsentOperation, isLoaded, Kernel } from '../src/kernel-service.ts'
import { makeKernel } from '../src/kernel.ts'
import { defineOperation } from '../src/operation.ts'
import { definePlugin } from '../src/plugin.ts'
import { coreThreads, threadsList } from './fixtures.ts'

const count = defineOperation({
  id: 'fixture.count',
  kind: 'query',
  description: 'fixture: counts threads, or answers -1 when nobody lists them',
  input: Schema.Struct({}),
  output: Schema.Int,
})

const counter = definePlugin({
  id: 'counter',
  version: '1.0.0',
  operations: [count],
  setup: Effect.succeed([
    contribute(count).impl({
      name: 'count',
      run: () =>
        Effect.flatMap(Kernel, kernel => kernel.invoke(threadsList, { project: 'p1' })).pipe(
          Effect.map(threads => threads.length),
          Effect.orElseSucceed(() => -1),
        ),
    }),
  ]),
})

describe('AbsentOperation', () => {
  it.live('hears of every operation a call looks up and does not find, also when the implementation handles it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([counter])
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      const hearing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.andThen(
          Ref.set(heard, []),
          Effect.provideService(effect, AbsentOperation, id => Ref.update(heard, ids => [...ids, id])),
        )

      assert.strictEqual(yield* hearing(kernel.invoke(count, {})), -1)
      assert.deepStrictEqual(yield* Ref.get(heard), [threadsList.id], 'a nested typed call')
      assert.isTrue(Option.isNone(yield* hearing(Effect.option(kernel.operation('nobody.here')))))
      assert.deepStrictEqual(yield* Ref.get(heard), ['nobody.here'], 'a lookup')
      assert.isFalse(yield* hearing(isLoaded(kernel, 'nobody.asks')))
      assert.deepStrictEqual(yield* Ref.get(heard), ['nobody.asks'], 'a question whether it is loaded')
      assert.isTrue(Option.isNone(yield* hearing(Effect.option(kernel.invokeEncoded('nobody.here', {})))))
      assert.include(yield* Ref.get(heard), 'nobody.here', 'an encoded call')
      assert.isTrue(Option.isNone(yield* hearing(Effect.option(Stream.runDrain(kernel.streamEncoded('nobody.here', {}))))))
      assert.include(yield* Ref.get(heard), 'nobody.here', 'an encoded stream')
    }),
  )

  it.live('changes no answer and hears nothing when the operation is there', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, counter])
      assert.isTrue(yield* isLoaded(kernel, count.id))
      const answer = yield* kernel.invoke(count, {})
      assert.isAbove(answer, 0)
      const same = yield* Effect.provideService(kernel.invoke(count, {}), AbsentOperation, id => Effect.die(`${id} is loaded`))
      assert.strictEqual(same, answer)
    }),
  )
})
