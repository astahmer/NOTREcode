import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Message, messagesList, messagesSend } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { alice, createThread, database, recordingTracer, send, text } from './harness.ts'

/** Posts one message under a correlation id, as a re-runnable step does with its idempotency key. */
const postUnder = (kernel: KernelShape, thread: string, correlationId: string, value: string) =>
  kernel.invoke(messagesSend, { thread, parts: [text(value)] }).pipe(withInvocation({ ...alice, correlationId }))

const bodies = (page: { readonly messages: ReadonlyArray<Message> }) =>
  page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))

describe('messages.list among the newest messages', () => {
  it.effect('finds a marked message inside the window and none behind it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Extension', kind: 'fixture.mark', data: {} }] }).pipe(withInvocation(alice))
      yield* Effect.forEach(['one', 'two'], value => send(kernel, thread.id, value))
      const marked = (within: number) =>
        Effect.map(kernel.invoke(messagesList, { thread: thread.id, extension: 'fixture.mark', within, order: 'desc', limit: 1 }), page => page.messages.length)
      assert.deepStrictEqual(yield* Effect.forEach([2, 3, 50], marked), [0, 1, 1], 'the mark is the third newest of three messages')
    }).pipe(Effect.provide(database)),
  )
})

describe('messages.list without one participant', () => {
  it.effect('pages through what everyone else wrote, in both orders', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      const bob = { ...alice, participant: { ...alice.participant, id: 'bob' } }
      for (const [who, value] of [
        [alice, 'a1'],
        [bob, 'b1'],
        [alice, 'a2'],
        [bob, 'b2'],
      ] as const)
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text(value)] }).pipe(withInvocation(who))
      const others = { thread: thread.id, notBy: 'bob' }
      const first = yield* kernel.invoke(messagesList, { ...others, limit: 1 })
      assert.deepStrictEqual(bodies(first), ['a1'])
      const second = yield* kernel.invoke(messagesList, { ...others, limit: 1, cursor: first.next ?? 0 })
      assert.deepStrictEqual([bodies(second), second.next], [['a2'], null])
      assert.deepStrictEqual(bodies(yield* kernel.invoke(messagesList, { ...others, order: 'desc' })), ['a2', 'a1'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('says on its span how much of the thread it went over', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      const bob = { ...alice, participant: { ...alice.participant, id: 'bob' } }
      yield* send(kernel, thread.id, 'a1')
      yield* Effect.forEach(
        Array.from({ length: 30 }, (_, index) => `b${index}`),
        value => send(kernel, thread.id, value, bob),
      )
      yield* postUnder(kernel, thread.id, 'step:1', 'a2')
      const walked = (input: Omit<typeof messagesList.input.Type, 'thread'>) =>
        Effect.gen(function* () {
          const { spans, tracer } = recordingTracer()
          yield* kernel.invoke(messagesList, { thread: thread.id, ...input }).pipe(Effect.withSpan('asker'), Effect.withTracer(tracer))

          if (input.notBy === 'bob' && input.cursor === undefined && input.within === undefined) {
            const attrs = spans.find(span => span.attributes.has('messagesWalked'))?.attributes
            assert.isDefined(attrs)
            assert.isAbove(Number(attrs.get('messagesSteps')), 1)
            assert.isNumber(attrs.get('messagesSqlMs'))
            assert.isNumber(attrs.get('messagesWaitMs'))
            assert.equal(attrs.get('messagesRows'), 2)
          }
          return spans.flatMap(span => (span.attributes.has('messagesWalked') ? [span.attributes.get('messagesWalked')] : []))
        })
      assert.deepStrictEqual(yield* walked({ notBy: 'bob' }), [32], 'from the start to the end: 32 messages for two')
      assert.deepStrictEqual(yield* walked({ notBy: 'bob', cursor: 31 }), [1], 'from the last place read')
      assert.deepStrictEqual(yield* walked({ notBy: 'alice', order: 'desc', limit: 2 }), [4], 'the newest four hold the three it needs')
      assert.deepStrictEqual(yield* walked({ notBy: 'bob', order: 'desc', within: 5 }), [5], 'never more than the window')
      assert.deepStrictEqual(yield* walked({ correlationId: 'step:1' }), [], 'found by its own index, nothing walked')
      assert.deepStrictEqual(yield* walked({}), [], 'a page without a filter passes over nothing')
    }).pipe(Effect.provide(database)),
  )
})

describe('messages.list by correlation id', () => {
  it.effect('filters a page to the messages posted under one id, however many newer messages arrived', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      const first = yield* postUnder(kernel, thread.id, 'step:1', 'first')
      yield* Effect.forEach(
        Array.from({ length: 60 }, (_, index) => `filler ${index}`),
        value => send(kernel, thread.id, value),
      )
      yield* postUnder(kernel, thread.id, 'step:2', 'last')

      const page = yield* kernel.invoke(messagesList, { thread: thread.id, correlationId: 'step:1' })
      assert.deepStrictEqual(
        page.messages.map(message => message.id),
        [first.id],
        'the key behind 60 newer messages is still found',
      )
      assert.isNull(page.next, 'one message is the whole page')

      const newest = yield* kernel.invoke(messagesList, { thread: thread.id, correlationId: 'step:2', order: 'desc', limit: 1 })
      assert.deepStrictEqual(bodies(newest), ['last'])

      const none = yield* kernel.invoke(messagesList, { thread: thread.id, correlationId: 'nope' })
      assert.deepStrictEqual(none, { messages: [], next: null })

      const all = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 2 })
      assert.deepStrictEqual(bodies(all), ['first', 'filler 0'], 'without a correlation id the page is unchanged')
      assert.strictEqual(all.next, all.messages.at(-1)?.seq, 'and its next cursor still points at the following page')
    }).pipe(Effect.provide(database)),
  )

  it.effect('keeps what the named runs posted, and nothing of a run whose id only starts the same', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* Effect.forEach(['run-1', 'run-1/step:1:model', 'run-10', 'run-10/step:1:model', 'run-1:7', 'run-2/step:1:model', 'run-3'], id =>
        postUnder(kernel, thread.id, id, id),
      )
      const of = (input: Omit<typeof messagesList.input.Type, 'thread'>) => kernel.invoke(messagesList, { thread: thread.id, ...input })
      assert.deepStrictEqual(bodies(yield* of({ runIds: ['run-2', 'run-1'] })), ['run-1', 'run-1/step:1:model', 'run-1:7', 'run-2/step:1:model'])
      const newest = yield* of({ runIds: ['run-2', 'run-1'], order: 'desc', limit: 1 })
      assert.deepStrictEqual(bodies(newest), ['run-2/step:1:model'])
      assert.deepStrictEqual(bodies(yield* of({ runIds: ['run-2', 'run-1'], order: 'desc', limit: 5, cursor: newest.next ?? 0 })), [
        'run-1:7',
        'run-1/step:1:model',
        'run-1',
      ])
      assert.deepStrictEqual(yield* of({ runIds: [] }), { messages: [], next: null })
    }).pipe(Effect.provide(database)),
  )

  it.effect('looks a correlation id and the runs up in their index, in both orders, instead of walking the thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* postUnder(kernel, thread.id, 'step:1', 'first')
      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text' && typeof value === 'string' && /(?:AND|posted\.)\s*correlation_id/.test(value)) statements.push(value)
            attribute(key, value)
          }
          return span
        },
      })
      yield* Effect.forEach(['asc', 'desc'] as const, order =>
        Effect.forEach([{ correlationId: 'step:1' }, { runIds: ['step'] }], filter =>
          kernel.invoke(messagesList, { thread: thread.id, ...filter, order, limit: 1 }),
        ),
      ).pipe(Effect.provideService(Tracer.Tracer, recording))
      assert.strictEqual(statements.length, 4, 'one statement per order and filter')
      const sql = yield* SqlClient.SqlClient
      for (const statement of statements) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
          Array.from({ length: statement.split('?').length - 1 }, () => 1),
        )
        const steps = plan.map(step => step.detail).join('\n')
        assert.include(steps, 'messages_by_correlation (thread_id=? AND correlation_id', steps)
        assert.notMatch(steps, /seq[<>]\?/, `no walk along the thread: ${steps}`)
      }
    }).pipe(Effect.provide(database)),
  )
})
