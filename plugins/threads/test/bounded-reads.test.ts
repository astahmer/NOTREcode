import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { statementPlans } from '@notrecode/storage/testing'
import { Cause, Effect, Exit, Logger, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { messagesList, presenceGet, threadsDiff, threadsExport, threadsFork, threadsImport, threadsRename, threadsTurns } from '../src/contracts.ts'
import { makeThreadsPlugin } from '../src/index.ts'
import { MessagePages } from '../src/message-pages.ts'
import { makeStore } from '../src/store.ts'
import { alice, createThread, database, send, seqs, watchMessages } from './harness.ts'

/** A thread that already holds `count` messages, as another process would have left it: written by one statement. */
const longThread = Effect.fn('test long thread')(function* (kernel: KernelShape, count: number) {
  const sql = yield* SqlClient.SqlClient
  const thread = yield* createThread(kernel)
  yield* addRows(sql, thread.id, 1, count)

  return thread.id
})

const addRows = (sql: SqlClient.SqlClient, thread: string, from: number, to: number) =>
  sql`WITH RECURSIVE n(seq) AS (SELECT ${from} UNION ALL SELECT seq + 1 FROM n WHERE seq < ${to})
    INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
    SELECT ${thread} || ':' || seq, ${thread}, seq, '[{"_tag":"Text","text":"m' || seq || '"}]',
      json_object('id', 'alice', 'kind', CASE WHEN seq % 10 = 1 THEN 'human' ELSE 'agent' END, 'installation', NULL), NULL, 'c' || seq, 1700000000000 + seq FROM n`

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, n) => from + n)

const perRow = { input: Schema.Array(Schema.String), output: Schema.Finite }
const rowsList = defineOperation({ id: 'rows.list', kind: 'query', description: 'A list that reads each of its rows.', ...perRow })
const rowsSweep = defineOperation({ id: 'rows.sweep', kind: 'mutation', description: 'A pass over the same rows.', ...perRow })

/** Reads the newest message of each thread it is given, under the span the tracing plugin gives each operation. */
const readsPerRow = definePlugin({
  id: 'test-rows',
  version: '0.0.0',
  operations: [rowsList, rowsSweep],
  setup: Effect.succeed(
    [rowsList, rowsSweep].map(operation =>
      contribute(operation).impl({
        name: 'per-row',
        run: threads =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const pages = yield* Effect.forEach(threads, thread =>
              kernel.invoke(messagesList, { thread, order: 'desc', limit: 1 }).pipe(Effect.withSpan('one row'), Effect.orDie),
            )

            return pages.length
          }).pipe(Effect.withSpan(`op ${operation.id}`, { attributes: { 'operation.id': operation.id } })),
      }),
    ),
  ),
})

describe('reads of a long thread', () => {
  it.live('a watch that names neither tail nor cursor opens on the newest page', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      const thread = yield* longThread(kernel, 1_200)
      const watch = yield* watchMessages(kernel, { thread })
      assert.deepStrictEqual(seqs(watch.first), range(1_151, 1_200))
      assert.strictEqual(watch.first._tag === 'Snapshot' ? watch.first.earlier : undefined, 1_151)
      yield* send(kernel, thread, 'next')
      assert.deepStrictEqual(seqs(yield* watch.next), [1_201])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('a watch resumed after a long absence gets every message it missed once, in order, a page at a time', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      const thread = yield* longThread(kernel, 1_200)
      const watch = yield* watchMessages(kernel, { thread, cursor: 10 })
      assert.deepStrictEqual(seqs(watch.first), range(11, 510), 'the snapshot is one page')
      const rest: Array<number> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads the stream in order
      while (rest.length < 690) rest.push(...seqs(yield* watch.next))
      assert.deepStrictEqual(rest, range(511, 1_200))
      yield* send(kernel, thread, 'next')
      assert.deepStrictEqual(seqs(yield* watch.next), [1_201])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('a watch that finds a gap of several pages fills it before the message that showed it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      const thread = yield* longThread(kernel, 5)
      const watch = yield* watchMessages(kernel, { thread, tail: 5 })
      yield* addRows(yield* SqlClient.SqlClient, thread, 6, 1_105)
      yield* send(kernel, thread, 'after the gap')
      const got: Array<number> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads the stream in order
      while (got.length < 1_101) got.push(...seqs(yield* watch.next))
      assert.deepStrictEqual(got, range(6, 1_106))
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('the store refuses a page without a real limit, which SQLite would read as the whole thread', () =>
    Effect.gen(function* () {
      yield* makeKernelWithBus([makeThreadsPlugin()])
      const store = makeStore({ sql: yield* SqlClient.SqlClient })
      for (const limit of [-1, 0]) {
        const exit = yield* Effect.exit(store.listMessages({ thread: 't', cursor: undefined, order: 'asc', limit }))
        assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause), `limit ${limit}`)
      }
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('every statement that returns messages carries a limit and walks an index', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      const thread = yield* longThread(kernel, 3_000)
      const fork = yield* kernel.invoke(threadsFork, { threadId: thread, atSeq: 1_200 }).pipe(withInvocation(alice))
      const reads = Effect.gen(function* () {
        yield* kernel.invoke(messagesList, { thread })
        yield* kernel.invoke(messagesList, { thread, order: 'desc', limit: 1 })
        yield* kernel.invoke(messagesList, { thread, correlationId: 'c7' })
        yield* kernel.invoke(messagesList, { thread, extension: 'agent.step', within: 100 })
        const exported = yield* kernel.invoke(threadsExport, { threadId: thread })
        assert.lengthOf(exported.messages, 3_000)
        const diff = yield* kernel.invoke(threadsDiff, { threadId: fork.id, otherThreadId: thread })
        assert.deepInclude(diff, { common: 1_200, commonSeq: 1_200 })
        assert.deepStrictEqual([diff.left.after, diff.right.after, diff.right.messages.length], [0, 1_800, 50])
        yield* kernel.invoke(threadsTurns, { thread, last: 5 })
        yield* Effect.scoped(watchMessages(kernel, { thread }))
        yield* Effect.scoped(watchMessages(kernel, { thread, cursor: 100 }))
      }).pipe(withInvocation(alice))
      const plans = yield* statementPlans(yield* SqlClient.SqlClient, reads, statement => /\bFROM messages\b/u.test(statement))
      assert.isAbove(plans.length, 10)
      for (const { statement, steps } of plans) {
        assert.isFalse(
          steps.some(step => /^SCAN (?:messages|m|said)\b/u.test(step)),
          `reads the table of every thread: ${statement}\n${steps.join('\n')}`,
        )
        if (/^\s*SELECT id, thread_id/u.test(statement)) assert.match(statement, /LIMIT \?\s*$/u)
      }
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('a page of an imported thread leaves the ids it was imported with unread, and an unknown thread is still refused', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      const document = yield* kernel.invoke(threadsExport, { threadId: yield* longThread(kernel, 20) })
      const thread = (yield* kernel.invoke(threadsImport, { document, asNew: true })).id
      const sql = yield* SqlClient.SqlClient
      // An import record without its fields: whatever reads it fails, so a page that answers has not read it.
      yield* sql`UPDATE threads SET imported_from = '{}' WHERE id = ${thread}`
      assert.lengthOf((yield* kernel.invoke(messagesList, { thread })).messages, 20)
      assert.lengthOf((yield* kernel.invoke(threadsTurns, { thread })).turns, 2)
      assert.deepStrictEqual(seqs((yield* watchMessages(kernel, { thread, tail: 5 })).first), range(16, 20))
      yield* kernel.invoke(presenceGet, { thread })

      const unknown = { thread: 'nope' }
      assert.strictEqual((yield* Effect.flip(kernel.invoke(messagesList, unknown)))._tag, 'ThreadNotFound')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsTurns, unknown)))._tag, 'ThreadNotFound')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(presenceGet, unknown)))._tag, 'ThreadNotFound')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(database)),
  )

  it.live('an answer about an imported thread leaves out the ids its messages had, and its row keeps them', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      const document = yield* kernel.invoke(threadsExport, { threadId: yield* longThread(kernel, 20) })
      const imported = yield* kernel.invoke(threadsImport, { document, asNew: true })
      const source = { threadId: document.thread.id, exportedAt: document.exportedAt }
      const sql = yield* SqlClient.SqlClient
      const stored = { ...source, messageIds: document.messages.map(message => message.id) }
      const row = sql`SELECT imported_from FROM threads WHERE id = ${imported.id}`
      assert.deepStrictEqual(yield* row, [{ imported_from: JSON.stringify(stored) }])

      // As many ids as an import of 70,000 messages leaves, none of a kind the row may hold: an answer that loaded them would fail.
      const unreadable = JSON.stringify({ ...source, messageIds: range(1, 70_000) })
      yield* sql`UPDATE threads SET imported_from = ${unreadable} WHERE id = ${imported.id}`
      yield* send(kernel, imported.id, 'one more')
      const store = makeStore({ sql })
      const listed = (yield* store.listThreads({})).find(thread => thread.id === imported.id)
      const answers = [imported, yield* store.getThread(imported.id), listed, yield* kernel.invoke(threadsRename, { thread: imported.id, title: 'Renamed' })]
      for (const answer of answers) assert.deepStrictEqual(answer?.importedFrom, source)
      assert.deepStrictEqual(yield* row, [{ imported_from: unreadable }])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(database)),
  )

  it.live('a caller that walks a long thread by hand is named once; a declared read is not', () =>
    Effect.gen(function* () {
      const lines: Array<string> = []
      const heard = Logger.make(({ message }) => void lines.push(JSON.stringify(message)))
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ longReadRows: 1_000 })])
      const thread = yield* longThread(kernel, 2_500)
      const byHand = Effect.gen(function* () {
        let cursor: number | undefined
        while (true) {
          const page = yield* kernel.invoke(messagesList, cursor === undefined ? { thread, limit: 500 } : { thread, limit: 500, cursor })
          if (page.next === null) return
          cursor = page.next
        }
      }).pipe(Effect.withSpan('careless report'))
      const declared = MessagePages.whole(input => kernel.invoke(messagesList, input), { query: { thread }, why: 'a test' })
      const logged = Effect.provide(Logger.layer([heard]))

      assert.lengthOf(yield* declared.pipe(withInvocation(alice), logged), 2_500)
      assert.deepStrictEqual(lines, [])
      yield* byHand.pipe(withInvocation(alice), logged)
      assert.lengthOf(lines, 1)
      assert.include(lines[0], 'careless report')
      assert.include(lines[0], thread)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('a query that reads the messages of each of its rows is named once; one within the bound and a pass that changes things are not', () =>
    Effect.gen(function* () {
      const lines: Array<string> = []
      const heard = Logger.make(({ message }) => void lines.push(JSON.stringify(message)))
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ rowReadThreads: 3 }), readsPerRow])
      const threads = yield* Effect.forEach(range(1, 4), () => Effect.map(createThread(kernel), thread => thread.id))
      const logged = Effect.provide(Logger.layer([heard]))
      const list = (ids: ReadonlyArray<string>) => kernel.invoke(rowsList, ids).pipe(withInvocation(alice), logged)

      // Two calls of three rows are two lists, not one of six; the same row twice is one thread.
      yield* list(threads.slice(0, 3))
      yield* list([...threads.slice(1), ...threads.slice(1)])
      yield* kernel.invoke(rowsSweep, threads).pipe(withInvocation(alice), logged)
      assert.deepStrictEqual(lines, [])

      yield* list(threads)
      yield* list(threads)
      assert.lengthOf(lines, 1)
      assert.include(lines[0], 'rows.list')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('a bounded walk stops at its answer or at its bound, and says where to go on', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      const thread = yield* longThread(kernel, 1_200)
      const asked: Array<number | undefined> = []
      const read = (input: typeof messagesList.input.Type) => {
        asked.push(input.limit)
        return kernel.invoke(messagesList, input).pipe(withInvocation(alice))
      }
      const near = yield* MessagePages.upTo(read, { query: { thread, order: 'desc', limit: 4 }, atMost: 1_000, until: message => message.seq === 1_190 })
      assert.strictEqual(Option.getOrUndefined(near.found)?.seq, 1_190)
      assert.deepStrictEqual([near.messages.length, near.next, asked], [11, 1_190, [4, 16]])

      const none = yield* MessagePages.upTo(read, { query: { thread, order: 'desc' }, atMost: 700, until: () => false })
      assert.deepStrictEqual([none.messages.length, none.next, Option.isNone(none.found)], [700, 501, true])
      const enough = yield* MessagePages.upTo(read, { query: { thread, limit: 10 }, atMost: 1_000, enough: all => all.length >= 50 })
      assert.deepStrictEqual([enough.messages.length, enough.next], [50, 50], 'the page that makes it enough is the last')
      const end = yield* MessagePages.upTo(read, { query: { thread }, atMost: 5_000 })
      assert.deepStrictEqual([end.messages.length, end.next], [1_200, null])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
