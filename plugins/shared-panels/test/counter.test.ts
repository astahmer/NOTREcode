import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { SharedPanelRefused, sharedPanelsSet, sharedPanelsWatch } from '@notrecode/runtime-contracts/shared-panel-feed'
import { Effect, Path, Queue, Stream } from 'effect'
import { sharedPanelsPlugin } from '../src/index.ts'
import counterPlugin from './counter/src/plugin.ts'

const counter = { thread: 't1', kind: 'counter', id: 'votes' }

describe('a counter another plugin shares', () => {
  it.effect('two people follow it, one sets it, both see it, and a text is refused', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([counterPlugin, sharedPanelsPlugin()])
      const follow = (name: string) =>
        Effect.gen(function* () {
          const seen = yield* Queue.unbounded<number>()
          const ready = yield* Queue.unbounded<void>()
          yield* kernel.stream(sharedPanelsWatch, counter).pipe(
            Stream.provideService(CurrentInvocation, human(name)),
            Stream.runForEach(element =>
              Effect.gen(function* () {
                if (element.all) yield* Queue.offer(ready, undefined)
                for (const { value } of element.entries) if (typeof value === 'number') yield* Queue.offer(seen, value)
              }),
            ),
            Effect.forkScoped,
          )
          yield* Queue.take(ready)

          return seen
        })
      const alice = yield* follow('alice')
      const bob = yield* follow('bob')
      const set = (count: number, value: number | string) =>
        kernel
          .invoke(sharedPanelsSet, { ...counter, changes: [{ key: 'count', value }], write: { client: 'laptop', count } })
          .pipe(withInvocation(human('alice')))

      yield* set(1, 3)
      assert.strictEqual(yield* Queue.take(alice), 3)
      assert.strictEqual(yield* Queue.take(bob), 3)

      const refused = yield* Effect.flip(set(2, 'three'))
      assert.instanceOf(refused, SharedPanelRefused)
      assert.strictEqual(refused.reason, 'bad-value')
    }).pipe(Effect.scoped, Effect.provide([temporaryDatabase('counter.db'), Path.layer])),
  )

  it.effect('it loads without shared-panels too', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([counterPlugin])
      assert.isFalse(yield* Effect.isSuccess(kernel.operation('sharedPanels.set')))
    }).pipe(Effect.scoped, Effect.provide(Path.layer)),
  )
})
