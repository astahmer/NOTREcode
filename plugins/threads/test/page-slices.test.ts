import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { threadsPlugin } from '../src/index.ts'
import { briefText } from '../src/message-view.ts'
import { makeStore } from '../src/store.ts'
import { createThread, database, recordingTracer, statements } from './harness.ts'

/** The seqs left in the thread: 1 to 100 without every twentieth, as removed messages leave them. */
const kept = Array.from({ length: 100 }, (_, index) => index + 1).filter(seq => seq % 20 !== 0)

const longThread = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin])
  const thread = yield* createThread(kernel, { title: 'A long thread' })
  const sql = yield* SqlClient.SqlClient
  yield* sql`WITH RECURSIVE n(seq) AS (SELECT 1 UNION ALL SELECT seq + 1 FROM n WHERE seq < 100)
    INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
    SELECT 'm-' || seq, ${thread.id}, seq, '[{"_tag":"Text","text":"hi"}]', '{"id":"coder","kind":"agent","installation":null}', NULL, NULL, 'c', seq
    FROM n WHERE seq % 20 <> 0`

  return { sql, thread: thread.id, store: makeStore({ sql }) }
})

const seqsOf = (page: ReadonlyArray<{ readonly seq: number }>) => page.map(message => message.seq)

describe('a page of messages is read a few at a time', () => {
  it.live('other work gets its turn while the page is read', () =>
    Effect.gen(function* () {
      const { store, thread } = yield* longThread
      let turns = 0
      // `forever` lets the next fiber in after every round.
      const other = yield* Effect.sync(() => {
        turns += 1
      }).pipe(Effect.forever, Effect.forkChild)
      yield* Effect.yieldNow
      for (const read of [store.listMessages({ thread, cursor: undefined, order: 'desc', limit: 90 }), store.latestMessages({ thread, after: 0, limit: 90 })]) {
        turns = 0
        assert.strictEqual((yield* read).length, 90)
        assert.isAtLeast(turns, 2, 'a turn between every two steps')
      }
      yield* Fiber.interrupt(other)
    }).pipe(Effect.provide(database)),
  )

  it.live('a page that ends in its first step is read in one go, filtered or not', () =>
    Effect.gen(function* () {
      const { sql, store, thread } = yield* longThread
      yield* sql`DELETE FROM messages WHERE seq > 4`
      let turns = 0
      const other = yield* Effect.sync(() => {
        turns += 1
      }).pipe(Effect.forever, Effect.forkChild)
      yield* Effect.yieldNow
      turns = 0
      const read = [
        yield* store.listMessages({ thread, cursor: undefined, order: 'desc', limit: 50 }),
        yield* store.latestMessages({ thread, after: 0, limit: 50 }),
        yield* store.listMessages({ thread, cursor: undefined, order: 'asc', limit: 50, notBy: 'someone' }),
      ].map(seqsOf)
      assert.strictEqual(turns, 0, 'what the caller writes after it is seen together with what it wrote before')
      assert.deepStrictEqual(read, [
        [4, 3, 2, 1],
        [4, 3, 2, 1],
        [1, 2, 3, 4],
      ])
      yield* Fiber.interrupt(other)
    }).pipe(Effect.provide(database)),
  )

  it.live('a page read inside a transaction does not wait for a page that waits for the transaction', () =>
    Effect.gen(function* () {
      const { sql, store, thread } = yield* longThread
      const page = store.listMessages({ thread, cursor: undefined, order: 'desc', limit: 90 })
      const outside = yield* Effect.forkChild(page)
      yield* Effect.yieldNow
      assert.isUndefined(outside.pollUnsafe(), 'the page outside is between two steps')
      assert.lengthOf(yield* sql.withTransaction(page), 90)
      assert.lengthOf(yield* Fiber.join(outside), 90)
    }).pipe(Effect.provide(database)),
  )

  it.live('it holds the messages one statement would, in both orders and from any cursor', () =>
    Effect.gen(function* () {
      const { store, thread } = yield* longThread
      const newestFirst = kept.toReversed()
      for (const limit of [1, 9, 10, 11, 20, 94, 95, 96, 500]) {
        const list = (order: 'asc' | 'desc', cursor: number | undefined) => Effect.map(store.listMessages({ thread, cursor, order, limit }), seqsOf)
        assert.deepStrictEqual(yield* list('asc', undefined), kept.slice(0, limit))
        assert.deepStrictEqual(yield* list('desc', undefined), newestFirst.slice(0, limit))
        assert.deepStrictEqual(yield* list('asc', 40), kept.filter(seq => seq > 40).slice(0, limit))
        assert.deepStrictEqual(yield* list('desc', 41), newestFirst.filter(seq => seq < 41).slice(0, limit))
        assert.deepStrictEqual(seqsOf(yield* store.latestMessages({ thread, after: 55, limit })), newestFirst.filter(seq => seq > 55).slice(0, limit))
      }
    }).pipe(Effect.provide(database)),
  )

  it.live('a brief page is as brief in its last step as in its first', () =>
    Effect.gen(function* () {
      const { sql, store, thread } = yield* longThread
      yield* sql`UPDATE messages SET parts = json_array(json_object('_tag', 'Text', 'text', ${'x'.repeat(briefText + 500)}))`
      const page = yield* store.listMessages({ thread, cursor: undefined, order: 'desc', limit: 90, brief: true })
      const lengths = page.flatMap(({ parts }) => parts.map(part => (part._tag === 'Text' ? part.text.length : 0)))
      assert.lengthOf(lengths, 90)
      assert.deepStrictEqual([...new Set(lengths)], [briefText])
    }).pipe(Effect.provide(database)),
  )

  it.live('what is posted, changed or removed between two steps leaves the page whole and in order', () =>
    Effect.gen(function* () {
      const { sql, store, thread } = yield* longThread
      const between = (limit: number, order: 'asc' | 'desc', write: Effect.Effect<unknown, unknown>) =>
        Effect.gen(function* () {
          const reading = yield* Effect.forkChild(store.listMessages({ thread, cursor: undefined, order, limit }))
          // The first step has run and the page waits for its next turn.
          yield* Effect.yieldNow
          assert.isUndefined(reading.pollUnsafe(), 'the page is still being read')
          yield* write

          return yield* Fiber.join(reading)
        })
      const post = sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
        SELECT 'm-101', thread_id, 101, parts, author, NULL, NULL, 'c', 101 FROM messages WHERE id = 'm-1'`
      assert.deepStrictEqual(seqsOf(yield* between(500, 'desc', post)), kept.toReversed(), 'a page towards the past ends where it began')
      assert.deepStrictEqual(seqsOf(yield* between(500, 'asc', sql`DELETE FROM messages WHERE id IN ('m-1', 'm-90')`)), [
        ...kept.filter(seq => seq !== 90),
        101,
      ])
      const changed = yield* between(500, 'asc', sql`UPDATE messages SET parts = '[{"_tag":"Text","text":"new"}]' WHERE id = 'm-95'`)
      assert.deepStrictEqual(seqsOf(changed), [...kept.filter(seq => seq !== 1 && seq !== 90), 101])
      assert.deepStrictEqual(changed.find(message => message.seq === 95)?.parts, [{ _tag: 'Text', text: 'new' }])
    }).pipe(Effect.provide(database)),
  )

  it.live('a page nobody waits for any more stops between two steps', () =>
    Effect.gen(function* () {
      const { store, thread } = yield* longThread
      const { spans, tracer } = recordingTracer()
      const reading = yield* Effect.forkChild(
        store.listMessages({ thread, cursor: undefined, order: 'desc', limit: 90 }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
      )
      yield* Effect.yieldNow
      yield* Fiber.interrupt(reading)
      assert.lengthOf(statements(spans), 1)
    }).pipe(Effect.provide(database)),
  )

  it.live('model changes are one statement over their own index, however long the thread', () =>
    Effect.gen(function* () {
      const { sql, store, thread } = yield* longThread
      yield* sql`UPDATE messages SET parts = '[{"_tag":"Extension","kind":"agent.model","data":{}}]' WHERE seq IN (3, 41, 98)`
      const changes = (input: { readonly order: 'asc' | 'desc'; readonly limit: number; readonly cursor?: number }) =>
        Effect.gen(function* () {
          const { spans, tracer } = recordingTracer()
          const page = yield* store
            .listMessages({ thread, cursor: undefined, extension: 'agent.model', ...input })
            .pipe(Effect.withSpan('asker'), Effect.withTracer(tracer))

          return { seqs: seqsOf(page), statements: statements(spans).length }
        })
      assert.deepStrictEqual(yield* changes({ order: 'asc', limit: 500 }), { seqs: [3, 41, 98], statements: 1 })
      assert.deepStrictEqual(yield* changes({ order: 'desc', limit: 2 }), { seqs: [98, 41], statements: 1 })
      assert.deepStrictEqual(yield* changes({ order: 'desc', limit: 20, cursor: 41 }), { seqs: [3], statements: 1 })
    }).pipe(Effect.provide(database)),
  )

  /** The long thread with every message but the 1st, 50th and 99th by the agent `coder`. */
  const agentsThread = Effect.tap(
    longThread,
    ({ sql }) => sql`UPDATE messages SET author = '{"id":"alice","kind":"human","installation":null}' WHERE seq IN (1, 50, 99)`,
  )

  it.live('other work gets its turn while the few messages others wrote are looked for', () =>
    Effect.gen(function* () {
      const { store, thread } = yield* agentsThread
      let turns = 0
      const other = yield* Effect.sync(() => {
        turns += 1
      }).pipe(Effect.forever, Effect.forkChild)
      yield* Effect.yieldNow
      for (const order of ['asc', 'desc'] as const) {
        turns = 0
        const page = yield* store.listMessages({ thread, cursor: undefined, order, limit: 500, notBy: 'coder' })
        assert.deepStrictEqual(seqsOf(page), order === 'asc' ? [1, 50, 99] : [99, 50, 1])
        assert.isAtLeast(turns, 2, 'a turn between every two steps')
      }
      yield* Fiber.interrupt(other)
    }).pipe(Effect.provide(database)),
  )

  it.live('a filtered page holds the messages one statement would, in both orders and from any cursor', () =>
    Effect.gen(function* () {
      const { store, thread } = yield* agentsThread
      const people = [1, 50, 99]
      const agents = kept.filter(seq => !people.includes(seq))
      for (const limit of [1, 2, 3, 40, 500])
        for (const cursor of [undefined, 0, 1, 2, 49, 50, 51, 99, 100, 5000])
          for (const [filter, seqs] of [
            [{ notBy: 'coder' }, people],
            [{ author: 'agent' }, agents],
          ] as const) {
            const list = (order: 'asc' | 'desc') => Effect.map(store.listMessages({ thread, cursor, order, limit, ...filter }), seqsOf)
            assert.deepStrictEqual(yield* list('asc'), seqs.filter(seq => seq > (cursor ?? 0)).slice(0, limit))
            assert.deepStrictEqual(
              yield* list('desc'),
              seqs
                .filter(seq => seq < (cursor ?? 101))
                .toReversed()
                .slice(0, limit),
            )
          }
    }).pipe(Effect.provide(database)),
  )

  it.live('messages written while a filtered page is read are left to the next read, each of them once', () =>
    Effect.gen(function* () {
      const { sql, store, thread } = yield* agentsThread
      const read = (cursor: number | undefined) => Effect.map(store.listMessages({ thread, cursor, order: 'asc', limit: 500, notBy: 'coder' }), seqsOf)
      let written = 100
      // Another person and the agent write in turns, one message whenever the page lets other work in.
      const writer = yield* Effect.suspend(() => {
        written += 1
        return sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
          SELECT 'm-' || ${written}, thread_id, ${written}, parts, author, NULL, NULL, 'c', ${written} FROM messages WHERE id = ${written % 2 === 0 ? 'm-1' : 'm-2'}`
      }).pipe(Effect.andThen(Effect.yieldNow), Effect.repeat({ while: () => written < 400 }), Effect.forkChild)
      const first = yield* read(undefined)
      assert.isAbove(written, 101, 'messages were written while the page was read')
      yield* Fiber.join(writer)
      assert.deepStrictEqual(first, [1, 50, 99])
      assert.deepStrictEqual(
        yield* read(99),
        Array.from({ length: 300 }, (_, index) => index + 101).filter(seq => seq % 2 === 0),
      )
    }).pipe(Effect.provide(database)),
  )
})
