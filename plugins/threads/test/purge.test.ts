import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'

import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  messagesList,
  messagesSend,
  threadsArchive,
  threadsGet,
  threadsLink,
  threadsPurge,
  threadsPurgeable,
  threadsSearch,
  threadsUnarchive,
} from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { createThread, database, send } from './harness.ts'

describe('threads.purgeable and threads.purge', () => {
  it.effect('previews the archived threads past olderThanDays, then deletes only those still archived', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const old = yield* createThread(kernel, { title: 'Old branch' })
      yield* send(kernel, old.id, 'purge-me-marker')
      yield* kernel.invoke(messagesSend, { thread: old.id, parts: [{ _tag: 'Text', text: 'a line' }], once: 'session:1.0/parts' })
      const live = yield* createThread(kernel, { title: 'Live branch' })
      yield* send(kernel, live.id, 'keep-me-marker')

      // A child linked under the thread that will be purged: the link goes, the child stays readable.
      const child = yield* createThread(kernel, { title: 'Child' })
      yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: old.id, kind: 'delegation' })

      yield* TestClock.adjust('1 day')
      yield* kernel.invoke(threadsArchive, { thread: old.id })
      yield* TestClock.adjust('30 days')

      const preview = yield* kernel.invoke(threadsPurgeable, {})
      assert.deepStrictEqual(
        preview.threads.map(entry => [entry.thread.id, entry.messages]),
        [[old.id, 2]],
      )
      assert.isFalse(preview.more)
      assert.deepStrictEqual((yield* kernel.invoke(threadsPurgeable, { olderThanDays: 60 })).threads, [], 'younger than asked: nothing to purge')
      assert.deepStrictEqual((yield* kernel.invoke(threadsPurgeable, { project: 'elsewhere' })).threads, [], 'another project: nothing')

      const purged = yield* kernel.invoke(threadsPurge, { threads: [old.id, live.id, 'nope'], confirm: true })
      assert.deepStrictEqual(purged.purged, [old.id])
      assert.deepStrictEqual(purged.skipped, [
        { thread: live.id, reason: 'not-archived' },
        { thread: 'nope', reason: 'not-found' },
      ])

      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsGet, { thread: old.id })))._tag, 'ThreadNotFound')
      assert.deepStrictEqual((yield* kernel.invoke(threadsSearch, { query: 'purge-me-marker' })).hits, [], 'its search entries go too')
      const sql = yield* SqlClient.SqlClient
      assert.deepStrictEqual(yield* sql`SELECT rowid FROM thread_search_words WHERE thread_search_words MATCH '"purge-me-marker"'`, [], 'nor do their words')
      assert.deepStrictEqual(yield* sql`SELECT once FROM message_once WHERE thread_id = ${old.id}`, [], 'nor does what its messages were made from')
      assert.deepStrictEqual(yield* sql`SELECT seq FROM thread_turns WHERE thread_id = ${old.id}`, [], 'nor do its turns, which hold the start of its messages')
      assert.deepStrictEqual(yield* sql`SELECT read_to FROM thread_turn_reads WHERE thread_id = ${old.id}`, [])
      assert.deepStrictEqual(yield* sql`SELECT upto FROM thread_turn_spans WHERE thread_id = ${old.id}`, [])
      assert.deepStrictEqual(
        (yield* kernel.invoke(messagesList, { thread: live.id })).messages.map(message => message.parts),
        [[{ _tag: 'Text', text: 'keep-me-marker' }]],
        'the live thread keeps its messages',
      )
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: child.id })).title, 'Child', 'a linked child still loads')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a thread unarchived since the preview is skipped, and a purge without confirm never runs', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* kernel.invoke(threadsArchive, { thread: thread.id })
      yield* TestClock.adjust('31 days')
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsPurgeable, {})).threads.map(entry => entry.thread.id),
        [thread.id],
      )

      yield* kernel.invoke(threadsUnarchive, { thread: thread.id })

      const skipped = yield* kernel.invoke(threadsPurge, { threads: [thread.id], confirm: true })
      assert.deepStrictEqual(skipped.purged, [])
      assert.deepStrictEqual(skipped.skipped, [{ thread: thread.id, reason: 'not-archived' }])

      const missingConfirm = yield* Effect.flip(kernel.invokeEncoded('threads.purge', { threads: [thread.id] }))
      assert.strictEqual(missingConfirm._tag, 'InvalidInput')
    }).pipe(Effect.provide(database)),
  )

  it.effect('more says a page holds fewer purgeable threads than the limit allows', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const first = yield* createThread(kernel, { title: 'First' })
      yield* TestClock.adjust('1 millis')
      yield* kernel.invoke(threadsArchive, { thread: first.id })
      const second = yield* createThread(kernel, { title: 'Second' })
      yield* TestClock.adjust('1 millis')
      yield* kernel.invoke(threadsArchive, { thread: second.id })
      yield* TestClock.adjust('31 days')

      const firstPage = yield* kernel.invoke(threadsPurgeable, { limit: 1 })
      assert.deepStrictEqual(
        firstPage.threads.map(entry => entry.thread.id),
        [first.id],
        'oldest archived first',
      )
      assert.isTrue(firstPage.more)
      const all = yield* kernel.invoke(threadsPurgeable, {})
      assert.deepStrictEqual(
        all.threads.map(entry => entry.thread.id),
        [first.id, second.id],
      )
      assert.isFalse(all.more)
    }).pipe(Effect.provide(database)),
  )
})
