import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { messagesList, messagesSend, threadsTurns } from '../src/contracts.ts'
import { makeThreadsPlugin } from '../src/index.ts'
import { MessagePages } from '../src/message-pages.ts'
import { alice, createThread, database } from './harness.ts'

/** The turns are worked out without a pause, so a test waits for them and not for a timer. */
const filling = makeThreadsPlugin({ turnFill: { pause: 0, calm: 0, resumeAfter: 0 } })

/** Nobody works the turns out while the test runs. */
const idle = makeThreadsPlugin({ turnFill: { pause: '1 hour', calm: 0, resumeAfter: '1 hour' } })

/** `upto` messages: a person wrote 1, 2, 300 and 301, an agent the others. */
const threadOf = Effect.fnUntraced(function* (plugin: typeof filling, upto: number) {
  const kernel = yield* makeKernelWithBus([plugin])
  const thread = yield* createThread(kernel, { title: 'A long run' })
  const sql = yield* SqlClient.SqlClient
  yield* sql`WITH RECURSIVE n(seq) AS (SELECT 1 UNION ALL SELECT seq + 1 FROM n WHERE seq < ${upto})
    INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
    SELECT 'm-' || seq, ${thread.id}, seq, '[{"_tag":"Text","text":"hi"}]',
      CASE WHEN seq IN (1, 2, 300, 301) THEN '{"id":"alice","kind":"human","installation":null}' ELSE '{"id":"coder","kind":"agent","installation":null}' END,
      NULL, NULL, 'c', seq FROM n`

  return { kernel, thread: thread.id, sql }
})

/** Waits until the server has worked every turn out: until then a page may end early and say so. */
const workedOut = Effect.fnUntraced(function* (kernel: KernelShape, thread: string) {
  while ((yield* kernel.invoke(threadsTurns, { thread })).missingBefore !== undefined) yield* Effect.yieldNow
})

const longThread = Effect.gen(function* () {
  const { kernel, thread, sql } = yield* threadOf(filling, 1200)
  yield* workedOut(kernel, thread)
  const page = (input: { readonly order: 'asc' | 'desc'; readonly limit: number; readonly cursor?: number }) =>
    Effect.map(kernel.invoke(messagesList, { thread, author: 'human', ...input }), ({ messages, next }) => ({
      seqs: messages.map(message => message.seq),
      next,
    }))

  return { kernel, thread, sql, page }
})

describe('what a person wrote in a thread', () => {
  it.live('is found without reading the messages of the others', () =>
    Effect.gen(function* () {
      const { page, sql } = yield* longThread
      assert.deepStrictEqual(yield* page({ order: 'desc', limit: 1 }), { seqs: [301], next: 301 })
      // An author nothing can parse: reading one of these rows' authors again would fail the page.
      yield* sql`UPDATE messages SET author = 'not json' WHERE seq NOT IN (1, 2, 300, 301)`
      assert.deepStrictEqual(yield* page({ order: 'desc', limit: 5 }), { seqs: [301, 300, 2, 1], next: null })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('comes in both orders, page by page, with what was written or removed since', () =>
    Effect.gen(function* () {
      const { kernel, page, sql, thread } = yield* longThread
      assert.deepStrictEqual(yield* page({ order: 'asc', limit: 3 }), { seqs: [1, 2, 300], next: 300 })
      assert.deepStrictEqual(yield* page({ order: 'asc', limit: 3, cursor: 300 }), { seqs: [301], next: null })
      assert.deepStrictEqual(yield* page({ order: 'desc', limit: 2, cursor: 301 }), { seqs: [300, 2], next: 2 })
      const sent = yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'one more' }] }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* page({ order: 'desc', limit: 2 }), { seqs: [sent.seq, 301], next: 301 })
      yield* sql`DELETE FROM messages WHERE thread_id = ${thread} AND seq IN (2, 301)`
      assert.deepStrictEqual(yield* page({ order: 'desc', limit: 2 }), { seqs: [sent.seq, 300], next: 300 })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // 3,000 messages: more than one page goes over, so both orders end early at least once.
  it.live('is found whole by going on from `next` while the turns are not worked out', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(idle, 3000)
      const read = (order: 'asc' | 'desc') =>
        Stream.runCollect(
          MessagePages.each(page => kernel.invoke(messagesList, page), { query: { thread, author: 'human', order, limit: 3 }, why: 'test' }),
        ).pipe(
          Effect.map(pages => ({
            seqs: pages.flatMap(page => page.messages.map(message => message.seq)),
            early: pages.some(page => page.messages.length < 3 && page.next !== null),
          })),
        )
      assert.deepStrictEqual(yield* read('desc'), { seqs: [301, 300, 2, 1], early: true })
      assert.deepStrictEqual(yield* read('asc'), { seqs: [1, 2, 300, 301], early: true })
      assert.isDefined((yield* kernel.invoke(threadsTurns, { thread })).missingBefore, 'still not worked out')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('is found whole when the turns are worked out between an early page and the next', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(filling, 3000)
      const query = { thread, author: 'human', order: 'desc' } as const
      const early = yield* kernel.invoke(messagesList, query)
      assert.deepStrictEqual([early.messages, early.partial], [[], true])
      yield* workedOut(kernel, thread)
      const rest = yield* kernel.invoke(messagesList, { ...query, ...(early.next === null ? {} : { cursor: early.next }) })
      assert.deepStrictEqual([rest.messages.map(message => message.seq), rest.next], [[301, 300, 2, 1], null])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
