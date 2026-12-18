import * as NodeServices from '@effect/platform-node/NodeServices'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { EventBus, EventBuses } from '@notrecode/events-bus'
import { Console, Effect, Layer, Stream } from 'effect'
import { messagesWatch } from '../../src/contracts.ts'
import { threadsPlugin } from '../../src/index.ts'
import { alice, createThread, database, send } from '../harness.ts'

/**
 * The child that answers whether an open `messages.watch` still holds the first page it sent. It opens a watch on a
 * thread, takes the snapshot, forces collections while the watch stays open, and reports whether the snapshot's
 * message list was collected; a delta afterwards proves the watch was still live.
 *
 * Run: `node --expose-gc plugins/threads/test/fixtures/watch-snapshot-collect.ts`. It prints one JSON line.
 */

let collected = false
const registry = new FinalizationRegistry<string>(() => {
  collected = true
})

const collect = Effect.promise(async () => {
  const gc = globalThis.gc
  if (gc === undefined) return false
  for (let pass = 0; pass < 6; pass++) {
    gc()
    // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- a zero-delay macrotask, not a wait: no Effect primitive yields to the task queue
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  return true
})

const main = Effect.gen(function* () {
  const kernel = yield* makeKernel([threadsPlugin])
  const thread = yield* createThread(kernel)
  yield* Effect.forEach(
    Array.from({ length: 50 }, (_, n) => `m${n + 1}`),
    value => send(kernel, thread.id, value),
    { discard: true },
  )
  const pull = yield* Stream.toPull(kernel.stream(messagesWatch, { thread: thread.id }).pipe(Stream.provideService(CurrentInvocation, alice)))
  const snapshotSize = yield* Effect.map(pull, events => {
    const snapshot = events[0]
    if (snapshot?._tag !== 'Snapshot') return -1
    registry.register(snapshot.messages, 'snapshot')
    return snapshot.messages.length
  })
  const forced = yield* collect
  if (!forced) {
    yield* Console.log(JSON.stringify({ failed: 'gc is not exposed', hint: 'Run the child with node --expose-gc' }))
    return
  }
  yield* send(kernel, thread.id, 'after')
  const live = yield* Effect.map(pull, events => events.some(event => event._tag === 'Delta'))
  yield* Console.log(JSON.stringify({ snapshotSize, collected, live }))
}).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(database, Layer.effect(EventBus, EventBuses.inProcess()))), Effect.provide(NodeServices.layer))

Effect.runPromise(main).catch(error => {
  console.log(
    JSON.stringify({ failed: String(error), hint: 'Run the child by hand: node --expose-gc plugins/threads/test/fixtures/watch-snapshot-collect.ts' }),
  )
})
