import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'

import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  messagesList,
  messagesSend,
  threadsArchive,
  threadsFork,
  threadsGet,
  threadsKeepForForks,
  threadsLink,
  threadsDelete,
  threadsDeletable,
  threadsSearch,
  threadsUnarchive,
} from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { createThread, database, send } from './harness.ts'

describe('threads.deletable and threads.delete', () => {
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

      const preview = yield* kernel.invoke(threadsDeletable, {})
      assert.deepStrictEqual(
        preview.threads.map(entry => [entry.thread.id, entry.messages]),
        [[old.id, 2]],
      )
      assert.isFalse(preview.more)
      assert.deepStrictEqual((yield* kernel.invoke(threadsDeletable, { olderThanDays: 60 })).threads, [], 'younger than asked: nothing to purge')
      assert.deepStrictEqual((yield* kernel.invoke(threadsDeletable, { project: 'elsewhere' })).threads, [], 'another project: nothing')

      const purged = yield* kernel.invoke(threadsDelete, { threads: [old.id, live.id, 'nope'], confirm: true })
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

  it.effect('a thread unarchived since the preview is skipped, and a purge without confirm only previews', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* kernel.invoke(threadsArchive, { thread: thread.id })
      yield* TestClock.adjust('31 days')
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsDeletable, {})).threads.map(entry => entry.thread.id),
        [thread.id],
      )

      yield* kernel.invoke(threadsUnarchive, { thread: thread.id })

      const skipped = yield* kernel.invoke(threadsDelete, { threads: [thread.id], confirm: true })
      assert.deepStrictEqual(skipped.purged, [])
      assert.deepStrictEqual(skipped.skipped, [{ thread: thread.id, reason: 'not-archived' }])

      yield* kernel.invoke(threadsArchive, { thread: thread.id })
      assert.deepStrictEqual(yield* kernel.invoke(threadsDelete, { threads: [thread.id, 'nope'] }), {
        purged: [],
        skipped: [{ thread: 'nope', reason: 'not-found' }],
        preview: [{ thread: thread.id, title: thread.title, messages: 0, forkCount: 0, forks: [], moves: [] }],
      })
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).id, thread.id, 'still there')
    }).pipe(Effect.provide(database)),
  )

  it.effect('says what the forks that stay lose while no loaded plugin keeps the texts of mentioned files', () =>
    Effect.gen(function* () {
      const kept = definePlugin({
        id: 'keeps',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(threadsKeepForForks).finalize({ name: 'keeps', map: output => Effect.succeed({ ...output, by: [...output.by, 'keeps'] }) }),
        ]),
      })
      const warnings = (plugins: Parameters<typeof makeKernelWithBus>[0], forks: number) =>
        Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([threadsPlugin, ...plugins])
          const thread = (yield* createThread(kernel)).id
          yield* send(kernel, thread, 'read @notes.md')
          if (forks > 0) yield* kernel.invoke(threadsFork, { threadId: thread })
          yield* kernel.invoke(threadsArchive, { thread })
          const listed = yield* kernel.invoke(threadsDeletable, { olderThanDays: 0 })
          const preview = yield* kernel.invoke(threadsDelete, { threads: [thread] })
          const done = yield* kernel.invoke(threadsDelete, { threads: [thread], confirm: true })
          assert.deepStrictEqual(done.purged, [thread])

          return [listed, preview, done].map(answer => answer.warning ?? '')
        }).pipe(Effect.scoped, Effect.provide(database))

      for (const warning of yield* warnings([], 1)) assert.include(warning, 'texts of files the messages mention')
      assert.deepStrictEqual(yield* warnings([], 0), ['', '', ''], 'nothing to lose without a fork')
      assert.deepStrictEqual(yield* warnings([kept], 1), ['', '', ''], 'nothing lost with a plugin that keeps them')
    }),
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

      const firstPage = yield* kernel.invoke(threadsDeletable, { limit: 1 })
      assert.deepStrictEqual(
        firstPage.threads.map(entry => entry.thread.id),
        [first.id],
        'oldest archived first',
      )
      assert.isTrue(firstPage.more)
      const all = yield* kernel.invoke(threadsDeletable, {})
      assert.deepStrictEqual(
        all.threads.map(entry => entry.thread.id),
        [first.id, second.id],
      )
      assert.isFalse(all.more)
    }).pipe(Effect.provide(database)),
  )
})
