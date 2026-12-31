import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { threadsArchive, threadsArchiveHolds, threadsCreate, threadsUnarchive } from '@notrecode/threads/contracts'
import { Effect, Queue, Ref, Stream } from 'effect'
import { triggersCreate, triggersDisable, triggersEnable, triggersGet, triggersList, triggersWatch } from '../src/index.ts'
import { TestClock } from 'effect/testing'
import { as, boot, type Recorded, scratch } from './harness.ts'

/** Archiving a thread left its wakes armed: each fired once into a thread that takes no message, and was then gone. */

const setup = Effect.gen(function* () {
  const { db } = yield* scratch
  const kernel = yield* boot({ db, calls: yield* Ref.make<ReadonlyArray<Recorded>>([]) })
  const thread = yield* as(kernel.invoke(threadsCreate, { title: 'waits' }))
  const other = yield* as(kernel.invoke(threadsCreate, { title: 'waits too' }))
  const arm = (name: string, threadId: string) =>
    as(
      kernel.invoke(triggersCreate, {
        name,
        source: { type: 'timer', config: { every: '1 hour' } },
        action: { _tag: 'Wake', threadId },
      }),
    )
  const state = (id: string) => Effect.map(kernel.invoke(triggersGet, { id }), trigger => ({ enabled: trigger.enabled, offBy: trigger.offBy ?? null }))

  return { kernel, thread, other, arm, state }
})

describe('archiving a thread', () => {
  it.effect('turns its wakes off and marks them, and leaves the wakes of other threads and the ones already off', () =>
    Effect.gen(function* () {
      const { kernel, thread, other, arm, state } = yield* setup
      const armed = yield* arm('look again', thread.id)
      const cancelled = yield* arm('cancelled before', thread.id)
      yield* as(kernel.invoke(triggersDisable, { id: cancelled.id }))
      const elsewhere = yield* arm('elsewhere', other.id)

      yield* as(kernel.invoke(threadsArchive, { thread: thread.id }))

      assert.deepStrictEqual(yield* state(armed.id), { enabled: false, offBy: 'archive' })
      assert.deepStrictEqual(yield* state(cancelled.id), { enabled: false, offBy: null })
      assert.deepStrictEqual(yield* state(elsewhere.id), { enabled: true, offBy: null })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('says so in the answer of the archive and of the restore, and says nothing for a thread without wakes', () =>
    Effect.gen(function* () {
      const { kernel, thread, other, arm } = yield* setup
      yield* arm('look again', thread.id)
      yield* arm('look at the errors', thread.id)

      const archived = yield* as(kernel.invoke(threadsArchive, { thread: thread.id }))
      assert.deepStrictEqual(archived.also, [{ by: 'triggers', text: '2 triggers disabled' }])
      const restored = yield* as(kernel.invoke(threadsUnarchive, { thread: thread.id }))
      assert.deepStrictEqual(restored.also, [{ by: 'triggers', text: '2 triggers still disabled' }])

      const quiet = yield* as(kernel.invoke(threadsArchive, { thread: other.id }))
      assert.notProperty(quiet, 'also')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps them off until the thread is restored and somebody turns them on', () =>
    Effect.gen(function* () {
      const { kernel, thread, arm, state } = yield* setup
      const armed = yield* arm('look again', thread.id)
      yield* as(kernel.invoke(threadsArchive, { thread: thread.id }))

      const refused = yield* Effect.flip(as(kernel.invoke(triggersEnable, { id: armed.id })))
      assert.strictEqual(refused._tag, 'InvalidTrigger')
      assert.include('hint' in refused ? refused.hint : '', `notre threads unarchive ${thread.id}`)

      yield* as(kernel.invoke(threadsUnarchive, { thread: thread.id }))
      assert.deepStrictEqual(yield* state(armed.id), { enabled: false, offBy: 'archive' })

      yield* as(kernel.invoke(triggersEnable, { id: armed.id }))
      assert.deepStrictEqual(yield* state(armed.id), { enabled: true, offBy: null })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('lists them for the thread however many wakes fired since, and says when a restore offers them back', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setup
      const once = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'look once',
          source: { type: 'timer', config: { after: '1 hour' } },
          action: { _tag: 'Wake', threadId: thread.id },
        }),
      )
      const filter = { threadId: thread.id, spentLimit: 0 }
      yield* as(kernel.invoke(threadsArchive, { thread: thread.id }))
      const listed = yield* as(kernel.invoke(triggersList, filter))
      assert.deepStrictEqual(
        listed.map(trigger => [trigger.id, trigger.offBy]),
        [[once.id, 'archive']],
      )

      const told = yield* Queue.unbounded<number>()
      yield* kernel.stream(triggersWatch, filter).pipe(
        Stream.runForEach(({ count }) => Queue.offer(told, count)),
        Effect.forkScoped,
      )
      assert.strictEqual(yield* Queue.take(told), 1)
      // The mark's row changes by its time, and the test clock stands still.
      yield* TestClock.adjust('1 second')
      yield* as(kernel.invoke(threadsUnarchive, { thread: thread.id }))
      assert.strictEqual(yield* Queue.take(told), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('forgets the mark of a wake somebody cancels for good', () =>
    Effect.gen(function* () {
      const { kernel, thread, arm, state } = yield* setup
      const armed = yield* arm('look again', thread.id)
      yield* as(kernel.invoke(threadsArchive, { thread: thread.id }))
      yield* as(kernel.invoke(triggersDisable, { id: armed.id }))

      assert.deepStrictEqual(yield* state(armed.id), { enabled: false, offBy: null })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('does not happen by itself while a wake is armed', () =>
    Effect.gen(function* () {
      const { kernel, thread, arm } = yield* setup
      const armed = yield* arm('look again', thread.id)
      const holds = Effect.map(kernel.invoke(threadsArchiveHolds, { thread: thread.id }), found => found.holds)

      const [hold, ...others] = yield* holds
      assert.deepStrictEqual(others, [])
      assert.strictEqual(hold?.reason, '"look again" will still wake it')
      assert.include(hold?.hint, `notre triggers disable ${armed.id}`)

      yield* as(kernel.invoke(triggersDisable, { id: armed.id }))
      assert.deepStrictEqual(yield* holds, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
