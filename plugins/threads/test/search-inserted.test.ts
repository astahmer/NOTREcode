import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { threadsArchive, threadsDelete, threadsSearch } from '../src/contracts.ts'
import { makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { ThreadSearchIndex } from '../src/search.ts'
import { alice, createThread, database, send } from './harness.ts'

/** The author of an instruction file the server puts into a thread. */
const service: Invocation = { participant: { id: 'rules', kind: 'service' }, scope: {}, correlationId: 'corr-rules' }

const rules = 'Rename a file with care. Every item has an owner. Ask questions early; rename, item, questions, rename.'

const search = (kernel: KernelShape, query: string) => Effect.map(kernel.invoke(threadsSearch, { query }), found => found.hits)

/** One thread where somebody asked, then three that only hold the rules; one of those also says a single word itself. */
const seed = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const asked = yield* createThread(kernel, { title: 'Sidebar' })
    yield* send(kernel, asked.id, rules, service)
    const question = yield* send(kernel, asked.id, 'can we rename items and questions?')
    const others = yield* Effect.forEach(['Fonts', 'Colours', 'Icons'], title => createThread(kernel, { title }))
    yield* Effect.forEach(others, thread => send(kernel, thread.id, rules, service), { discard: true })
    const [said] = others
    if (said !== undefined) yield* send(kernel, said.id, 'no questions so far')

    return { asked: asked.id, message: question.id, said: said?.id, others: others.map(thread => thread.id) }
  })

const writtenFirst = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const { asked, message, said, others } = yield* seed(kernel)
    const several = yield* search(kernel, 'rename items questions')
    assert.deepStrictEqual([several[0]?.thread.id, several[0]?.message], [asked, message], 'the thread where somebody wrote it, at that message')
    assert.strictEqual(several[1]?.thread.id, said, 'one word somebody wrote comes before every word of the rules')
    assert.sameMembers(
      several.map(hit => hit.thread.id),
      [asked, ...others],
      'the rules are still found',
    )

    const one = yield* search(kernel, 'rename')
    assert.deepStrictEqual([one[0]?.thread.id, one[0]?.message, one[0]?.matches], [asked, message, 2], 'one word too; each message that holds it counts')
    assert.strictEqual(one.length, 4)
  })

describe('text a service inserted', () => {
  it.live('ranks after what somebody wrote, and is not the message shown (FTS5)', () =>
    Effect.flatMap(makeKernelWithBus([threadsPlugin]), writtenFirst).pipe(Effect.provide(database)),
  )

  it.live('the same without the index', () =>
    Effect.flatMap(makeKernelWithBus([makeThreadsPlugin({ search: 'like' })]), writtenFirst).pipe(Effect.provide(database)),
  )

  it.live('a server notes the entries of an older build, once, and forgets them with their thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      const { asked } = yield* seed(kernel)
      const noted = Effect.map(sql<{ entry: number }>`SELECT entry FROM thread_search_inserted ORDER BY entry`, rows => rows.map(row => row.entry))
      const before = yield* noted
      assert.strictEqual(before.length, 4)

      yield* sql`DELETE FROM thread_search_inserted`
      yield* ThreadSearchIndex.noteInserted(sql)
      assert.deepStrictEqual(yield* noted, before)

      yield* sql`DELETE FROM thread_search_inserted`
      yield* ThreadSearchIndex.noteInserted(sql)
      assert.deepStrictEqual(yield* noted, [], 'a later start reads only the entries since the last one')

      yield* send(kernel, asked, rules, service)
      assert.strictEqual((yield* noted).length, 1, 'a new one is noted as it is written')
      assert.strictEqual((yield* search(kernel, 'rename'))[0]?.matches, 3)
      yield* kernel.invoke(threadsArchive, { thread: asked }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsDelete, { threads: [asked], confirm: true }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* noted, [])
    }).pipe(Effect.provide(database)),
  )

  it.live('a lost entry the walk over every message adds again is still text a service inserted', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      yield* seed(kernel)
      yield* sql`DELETE FROM thread_search_entries WHERE kind = 'message'`
      assert.deepStrictEqual(yield* sql`SELECT entry FROM thread_search_inserted`, [])

      yield* ThreadSearchIndex.backfill(sql, { every: 'message', rest: Effect.void })
      const kinds = yield* sql`SELECT json_extract(m.author, '$.kind') AS kind, count(*) AS entries FROM thread_search_inserted i
        JOIN thread_search_entries e ON e.rowid = i.entry JOIN messages m ON m.id = e.id GROUP BY kind`
      assert.deepStrictEqual(kinds, [{ kind: 'service', entries: 4 }])
    }).pipe(Effect.provide(database)),
  )
})
