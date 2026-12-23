import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { draftsKeep, draftsKept, draftsKeptWatch } from '../src/contracts.ts'
import { draftsPlugin } from '../src/index.ts'
import { makeKeptStore } from '../src/kept-store.ts'
import { alice, bob, database, databaseAt, open, takeUntil, withDatabaseFile } from './harness.ts'

/** The two operations that take a person's words out of the composer, in the shape the drafts plugin reads (`coauthors.test.ts`). */
const Part = Schema.TaggedStruct('Text', { text: Schema.String })
const messagesSend = defineOperation({
  id: 'messages.send',
  kind: 'mutation',
  exposure: ['default'],
  description: 'The threads plugin’s send: a thread and its parts.',
  input: Schema.Struct({ thread: Schema.String, parts: Schema.Array(Part) }),
  output: Schema.Struct({ thread: Schema.String }),
  error: Schema.String,
})
const queueAdd = defineOperation({
  id: 'agent.queue.add',
  kind: 'mutation',
  exposure: ['default'],
  description: 'The agent loop’s queue: a thread and the words that wait.',
  input: Schema.Struct({ threadId: Schema.String, text: Schema.String }),
  output: Schema.Struct({ threadId: Schema.String }),
  error: Schema.Never,
})
const sendsStandIn = definePlugin({
  id: 'sends-stand-in',
  version: '1.0.0',
  operations: [messagesSend, queueAdd],
  setup: Effect.succeed([
    contribute(messagesSend).impl({
      name: 'echo',
      strength: 'default',
      run: input => (input.thread === 'full' ? Effect.fail('the disk is full') : Effect.succeed({ thread: input.thread })),
    }),
    contribute(queueAdd).impl({ name: 'echo', strength: 'default', run: input => Effect.succeed({ threadId: input.threadId }) }),
  ]),
})

const keep = (
  kernel: KernelShape,
  input: { readonly text: string; readonly base: number; readonly write: string; readonly thread?: string },
  as: Invocation = alice,
) => kernel.invoke(draftsKeep, { thread: 'thread-1', ...input }).pipe(withInvocation(as))
const kept = (kernel: KernelShape, as: Invocation = alice, thread = 'thread-1') => kernel.invoke(draftsKept, { thread }).pipe(withInvocation(as))
const send = (kernel: KernelShape, text: string, thread = 'thread-1') =>
  kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(alice))
const watch = (kernel: KernelShape, as: Invocation = alice) => open(kernel.stream(draftsKeptWatch, { thread: 'thread-1' }), as)

describe('the draft kept for one person', () => {
  // Planted fault: a row keyed by thread alone shows Alice's words to Bob.
  it.effect('another device reads what was kept, and nobody else can', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      assert.deepStrictEqual(yield* kept(kernel), { thread: 'thread-1', text: '', seq: 0, write: null, emptied: null, updatedAt: 0 })
      assert.isTrue((yield* keep(kernel, { text: 'half a thought', base: 0, write: 'w1' })).kept)

      assert.strictEqual((yield* kept(kernel)).text, 'half a thought')
      assert.strictEqual((yield* kept(kernel, bob)).seq, 0, 'Bob has kept nothing here')
      assert.strictEqual((yield* kept(kernel, alice, 'thread-2')).seq, 0, 'another thread is another draft')
    }).pipe(Effect.provide(database)),
  )

  // Planted fault: without the base check the second device overwrites the first.
  it.effect('a write over a draft that moved on changes nothing and answers the draft as it is', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      yield* keep(kernel, { text: 'from the laptop', base: 0, write: 'laptop-1' })
      const refused = yield* keep(kernel, { text: 'from the phone', base: 0, write: 'phone-1' })

      assert.isFalse(refused.kept)
      assert.strictEqual(refused.draft.text, 'from the laptop')
      assert.strictEqual((yield* kept(kernel)).seq, 1)
    }).pipe(Effect.provide(database)),
  )

  // Planted fault: without the write id the retry is refused, and the page would join its own words twice.
  it.effect('a write sent again because its answer was lost is the same write', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      yield* keep(kernel, { text: 'once', base: 0, write: 'w1' })
      const again = yield* keep(kernel, { text: 'once', base: 0, write: 'w1' })

      assert.isTrue(again.kept)
      assert.strictEqual(again.draft.seq, 1, 'one change, not two')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a watcher gets the draft as it is, then what another device keeps, never another person’s', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      yield* keep(kernel, { text: 'one', base: 0, write: 'w1' })
      const phone = yield* watch(kernel)
      assert.strictEqual(phone.first.text, 'one')
      yield* keep(kernel, { text: 'of Bob', base: 0, write: 'b1' }, bob)
      yield* keep(kernel, { text: 'one two', base: 1, write: 'w2' })

      assert.strictEqual((yield* phone.next).text, 'one two', 'the next element is Alice’s own')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: without the `drafts-kept-sent` observer the watch never brings an emptied draft and the test times out.
  it.effect('a stored message empties the draft it carried, and leaves other words alone', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin, sendsStandIn])
      yield* keep(kernel, { text: 'newer words', base: 0, write: 'w1' })
      const phone = yield* watch(kernel)
      // A message that waited in the queue leaves now: its words are not the draft's. The next send proves it was looked at.
      yield* send(kernel, 'older words')
      yield* send(kernel, 'newer words')
      const cleared = yield* phone.next

      assert.strictEqual(cleared.text, '')
      assert.strictEqual(cleared.emptied, 'sent')
      assert.strictEqual(cleared.seq, 2, 'emptied once, by the message that carried it')

      yield* keep(kernel, { text: 'for the queue', base: 2, write: 'w2' })
      yield* kernel.invoke(queueAdd, { threadId: 'thread-1', text: 'for the queue' }).pipe(withInvocation(alice))
      assert.strictEqual((yield* takeUntil(phone.next, draft => draft.text === '')).emptied, 'sent', 'a queued message left the composer too')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted faults: comparing for equality only keeps "ship" as a draft after "ship it" was sent; without the time bound an
  // old draft goes with any message that starts like it.
  it.effect('a message says more than the draft kept a second before it, and the draft goes with it; an old draft does not', () =>
    Effect.gen(function* () {
      // The plugin's setup creates the table; the store is then driven directly, since the observer runs off the send's path.
      yield* makeKernelWithBus([draftsPlugin])
      const store = makeKeptStore(yield* SqlClient.SqlClient)
      const owner = { participant: 'alice', installation: '' }
      const thread = 'thread-1'
      yield* store.keep({ owner, thread, text: 'ship', base: 0, write: 'w1', emptied: 'deleted', at: 1_000 })
      const cleared = yield* store.sent({ owner, thread, text: 'ship it', at: 2_000 })
      assert.strictEqual(cleared?.emptied, 'sent')

      yield* store.keep({ owner, thread, text: 'ship', base: 2, write: 'w2', emptied: 'deleted', at: 3_000 })
      assert.isUndefined(yield* store.sent({ owner, thread, text: 'ship the other thing', at: 63_000 }))
      assert.strictEqual((yield* store.read(owner, thread)).text, 'ship')
    }).pipe(Effect.provide(database)),
  )

  // Planted fault: observing every outcome instead of `Succeeded` drops words that were never stored.
  it.effect('a send that fails keeps the draft', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin, sendsStandIn])
      yield* keep(kernel, { text: 'precious', base: 0, write: 'w1', thread: 'full' })
      const phone = yield* open(kernel.stream(draftsKeptWatch, { thread: 'full' }), alice)
      yield* Effect.exit(send(kernel, 'precious', 'full'))
      yield* keep(kernel, { text: 'precious!', base: 1, write: 'w2', thread: 'full' })

      assert.strictEqual((yield* phone.next).text, 'precious!', 'nothing emptied it in between')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('two processes on one database never overwrite each other', () =>
    withDatabaseFile(filename =>
      Effect.gen(function* () {
        const one = yield* Effect.provideContext(makeKernelWithBus([draftsPlugin]), yield* Layer.build(databaseAt(filename)))
        const two = yield* Effect.provideContext(makeKernelWithBus([draftsPlugin]), yield* Layer.build(databaseAt(filename)))
        const answers = yield* Effect.all([keep(one, { text: 'one', base: 0, write: 'w1' }), keep(two, { text: 'two', base: 0, write: 'w2' })], {
          concurrency: 'unbounded',
        })

        assert.strictEqual(answers.filter(answer => answer.kept).length, 1, 'one write lands')
        const winner = answers.find(answer => answer.kept)?.draft.text
        assert.deepStrictEqual([(yield* kept(one)).text, (yield* kept(two)).text], [winner, winner])
      }),
    ),
  )
})
