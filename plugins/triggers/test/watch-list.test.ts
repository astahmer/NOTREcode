import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Queue, Ref, Stream } from 'effect'
import { threadsCreate } from '@notrecode/threads/contracts'
import { triggersDisable, triggersWatch, wakeMe } from '../src/index.ts'
import { as, boot, type Recorded, scratch } from './harness.ts'

/** `triggers.watch`: what the thread's Automations row, card and count follow, so one armed elsewhere shows at once. */

describe('the watch of a thread’s triggers', () => {
  it.live('says how many are armed, again when one is armed or cancelled, and nothing for another thread’s', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db: dirs.db, calls })
      const thread = yield* as(kernel.invoke(threadsCreate, { title: 'Deploy' }))
      const other = yield* as(kernel.invoke(threadsCreate, { title: 'Another thread' }))
      const counts = yield* Queue.unbounded<number>()
      yield* kernel.stream(triggersWatch, { threadId: thread.id, enabled: true }).pipe(
        Stream.runForEach(({ count }) => Queue.offer(counts, count)),
        Effect.forkScoped,
      )
      assert.strictEqual(yield* Queue.take(counts), 0, 'it opens with the state now')

      yield* as(kernel.invoke(wakeMe, { threadId: other.id, on: 'timer', target: '1d', message: 'Another thread' }))
      const woken = yield* as(kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '1d', message: 'Check the deploy' }))
      assert.strictEqual(yield* Queue.take(counts), 1, 'the other thread’s said nothing')

      yield* as(kernel.invoke(triggersDisable, { id: woken.trigger.id }))
      assert.strictEqual(yield* Queue.take(counts), 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
