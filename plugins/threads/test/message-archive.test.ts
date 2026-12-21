import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { messagesList, threadsArchive, threadsPurge, threadsPurgeable, threadsSearch, threadsUnarchive } from '../src/contracts.ts'
import { threadsArchiveMessages } from '../src/message-archive-contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { createThread, database, send, texts, watchMessages } from './harness.ts'

/** The database file plus the file system the archive writes beside it. */
const onDisk = Layer.mergeAll(database, NodeFileSystem.layer, NodePath.layer)

const ColdRow = Schema.Struct({ file: Schema.String, rows: Schema.Number, upto_seq: Schema.Number })

const decodeColdRows = Schema.decodeUnknownEffect(Schema.Array(ColdRow))

const decodeCount = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ n: Schema.Number })]))

/** An archived thread a month old with three messages: the first two move, the newest stays. */
const archivedMonthAgo = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin])
  const thread = yield* createThread(kernel, { title: 'Old work' })
  yield* send(kernel, thread.id, 'alpha-cold-marker')
  yield* send(kernel, thread.id, 'beta 🧊 é')
  yield* send(kernel, thread.id, 'gamma newest')
  const before = (yield* kernel.invoke(messagesList, { thread: thread.id })).messages
  yield* kernel.invoke(threadsArchive, { thread: thread.id })
  yield* TestClock.adjust('31 days')

  return { kernel, thread: thread.id, before }
})

const coldOf = (thread: string) =>
  Effect.flatMap(SqlClient.SqlClient, sql =>
    Effect.flatMap(sql`SELECT file, rows, upto_seq FROM thread_cold_messages WHERE thread_id = ${thread}`, decodeColdRows),
  )

const hotMessages = (thread: string) =>
  Effect.flatMap(SqlClient.SqlClient, sql => Effect.flatMap(sql`SELECT COUNT(*) AS n FROM messages WHERE thread_id = ${thread}`, decodeCount)).pipe(
    Effect.map(([row]) => row.n),
  )

/** The segment's path: `archive/threads` beside the database file. */
const segmentPath = (file: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const path = yield* Path.Path
    const [main] = yield* Effect.flatMap(
      sql`SELECT file FROM pragma_database_list WHERE name = 'main'`,
      Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ file: Schema.String })])),
    )

    return path.join(path.dirname(main.file), 'archive', 'threads', file)
  })

describe('threads.archiveMessages', () => {
  it.effect('moves an archived thread’s older messages to a segment, search still finds them, and opening it restores them', () =>
    Effect.gen(function* () {
      const fixture = yield* archivedMonthAgo
      const kernel = fixture.kernel
      const dry = yield* kernel.invoke(threadsArchiveMessages, {})
      assert.deepStrictEqual([dry.threads, dry.messages, dry.segmentBytes], [1, 2, 0], 'a dry run counts and moves nothing')
      assert.isAbove(dry.bytes, 0)
      assert.strictEqual(yield* hotMessages(fixture.thread), 3)
      assert.deepStrictEqual((yield* kernel.invoke(threadsArchiveMessages, { olderThanDays: 60, apply: true })).threads, 0, 'archived too recently')

      const moved = yield* kernel.invoke(threadsArchiveMessages, { apply: true })
      assert.strictEqual(moved.threads, 1)
      assert.strictEqual(moved.messages, 2)
      assert.strictEqual(moved.bytes, dry.bytes, 'the move reports the bytes its dry run counted')
      assert.isAbove(moved.segmentBytes, 0)
      assert.strictEqual(yield* hotMessages(fixture.thread), 1, 'only the newest message stays in the database')
      const [cold] = yield* coldOf(fixture.thread)
      assert.strictEqual(cold?.rows, 2)
      assert.strictEqual(cold?.upto_seq, 2)
      const fs = yield* FileSystem.FileSystem
      const segment = yield* segmentPath(cold?.file ?? '')
      assert.isTrue(yield* fs.exists(segment))

      const hits = (yield* kernel.invoke(threadsSearch, { query: 'alpha-cold-marker', includeArchived: true })).hits
      assert.deepStrictEqual(
        hits.map(hit => hit.thread.id),
        [fixture.thread],
        'search finds a moved message',
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsPurgeable, {})).threads.map(entry => entry.messages),
        [3],
        'counts include the moved messages',
      )

      const opened = (yield* kernel.invoke(messagesList, { thread: fixture.thread })).messages
      assert.deepStrictEqual(opened, fixture.before, 'a page reads every message back, unchanged')
      assert.deepStrictEqual(yield* coldOf(fixture.thread), [], 'the record goes once the rows are back')
      assert.isFalse(yield* fs.exists(segment), 'and so does the segment')
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsSearch, { query: 'alpha-cold-marker', includeArchived: true })).hits.map(hit => hit.thread.id),
        [fixture.thread],
        'search still finds it once restored',
      )
    }).pipe(Effect.provide(onDisk)),
  )

  it.effect('unarchiving or watching a thread restores its messages, and a purge removes the segment', () =>
    Effect.gen(function* () {
      const fixture = yield* archivedMonthAgo
      const kernel = fixture.kernel
      yield* kernel.invoke(threadsArchiveMessages, { apply: true })
      yield* kernel.invoke(threadsUnarchive, { thread: fixture.thread })
      assert.strictEqual(yield* hotMessages(fixture.thread), 3, 'unarchive writes them back')
      assert.deepStrictEqual(yield* coldOf(fixture.thread), [])

      yield* kernel.invoke(threadsArchive, { thread: fixture.thread })
      yield* TestClock.adjust('31 days')
      yield* kernel.invoke(threadsArchiveMessages, { apply: true })
      const watched = yield* watchMessages(kernel, { thread: fixture.thread, tail: 10 })
      assert.deepStrictEqual(texts(watched.first), ['alpha-cold-marker', 'beta 🧊 é', 'gamma newest'], 'a bounded watch restores before its tail read')

      yield* kernel.invoke(threadsArchiveMessages, { apply: true })
      const [cold] = yield* coldOf(fixture.thread)
      const segment = yield* segmentPath(cold?.file ?? '')
      yield* kernel.invoke(threadsPurge, { threads: [fixture.thread], confirm: true })
      assert.deepStrictEqual(yield* coldOf(fixture.thread), [])
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(segment), 'a purge deletes the segment with the thread')
    }).pipe(Effect.provide(onDisk)),
  )
})
