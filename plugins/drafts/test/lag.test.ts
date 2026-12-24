import { assert, describe, it } from '@effect/vitest'
import { EventBus, EventBuses } from '@notrecode/events-bus'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Latch, Layer, Stream } from 'effect'
import { draftsWatch } from '../src/contracts.ts'
import { draftsTopicName, makeDraftsPlugin } from '../src/index.ts'
import { alice, bob, clientFrom, createDraft, database, push, textIn } from './harness.ts'

/**
 * One event per topic: the second write evicts the first, so a watcher that has not read yet lags. `hold` keeps the
 * watcher's reads of the drafts topic closed until the test opens it: whether a forked reader runs between two writes is
 * the scheduler's choice (effect 4.1.7 runs it sooner than 4.1.5 did), so the test makes "has not read yet" a signal.
 */
const hold = Latch.makeUnsafe(false)
const tinyBus = Layer.effect(
  EventBus,
  Effect.map(EventBuses.inProcess({ capacity: 1 }), bus => ({
    backend: bus.backend,
    head: bus.head,
    publish: bus.publish,
    subscribe: (topic, options) =>
      Effect.map(bus.subscribe(topic, options), deliveries => (topic.name === draftsTopicName ? Stream.unwrap(Effect.as(hold.await, deliveries)) : deliveries)),
  })),
)

describe('slow draft watcher', () => {
  it.live('lags past the live bus capacity and gets a fresh snapshot instead of silence', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeDraftsPlugin({ maxLogUpdates: 1 })])
      const created = yield* createDraft(kernel, { text: 'v0' })
      const pull = yield* Stream.toPull(kernel.stream(draftsWatch, { draftId: created.draft.id }).pipe(Stream.provideService(CurrentInvocation, alice)))
      assert.deepStrictEqual(
        (yield* pull).map(event => event._tag),
        ['Snapshot'],
      )

      const editor = clientFrom(created.state)
      for (let edit = 1; edit <= 2; edit += 1) {
        editor.append('!')
        yield* push(kernel, created.draft.id, editor)
      }
      // A third write on another draft is the only event the one-slot bus still keeps: the watcher's own deltas are
      // evicted by it, so only a `Lagged` delivery can wake a re-read.
      const other = yield* createDraft(kernel, { text: 'other' })
      const otherEditor = clientFrom(other.state)
      otherEditor.append('?')
      yield* push(kernel, other.draft.id, otherEditor, bob)

      // The held watcher's bus cursor is still at position 0: the retained event names another draft, so the fresh
      // snapshot proves the `Lagged` branch, not a delta that happened to survive.
      yield* hold.open
      const caught = yield* pull
      assert.deepStrictEqual(
        caught.map(event => event._tag),
        ['Snapshot'],
      )
      const [snapshot] = caught
      assert.strictEqual(snapshot?._tag === 'Snapshot' ? textIn(snapshot.state) : '', 'v0!!')
      assert.strictEqual(snapshot?._tag === 'Snapshot' ? snapshot.seq : -1, 2)
      editor.close()
      otherEditor.close()
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(database, tinyBus))),
  )
})
