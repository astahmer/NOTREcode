import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import { assert, describe, it } from '@effect/vitest'
import { statementPlans } from '@notrecode/storage/testing'
import { Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { messagesList, threadsArchive, threadsDelete, threadsDeletable, threadsSearch, threadsTurns, threadsUnarchive } from '../src/contracts.ts'
import { threadsArchiveMessages } from '../src/message-archive-contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { makeMessageArchive } from '../src/message-archive.ts'
import { makeStore } from '../src/store.ts'
import { makeThreadTurns } from '../src/thread-turns.ts'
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
  it.effect('reads every turn of a thread whose older messages moved to a segment', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* archivedMonthAgo
      yield* kernel.invoke(threadsArchiveMessages, { apply: true })
      assert.strictEqual(yield* hotMessages(thread), 1)
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsTurns, { thread })).turns.map(turn => turn.label),
        ['alpha-cold-marker', 'beta 🧊 é', 'gamma newest'],
      )
    }).pipe(Effect.provide(onDisk)),
  )

  it.effect('shows every turn again after messages moved away while its turns were being read', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* archivedMonthAgo
      yield* kernel.invoke(threadsArchiveMessages, { apply: true })
      // A read that began before the move: past the restore, it finds only the newest message left.
      const underWay = yield* makeThreadTurns(yield* SqlClient.SqlClient).listTurns({ thread })
      assert.deepStrictEqual(
        underWay.turns.map(turn => turn.label),
        ['gamma newest'],
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsTurns, { thread })).turns.map(turn => turn.label),
        ['alpha-cold-marker', 'beta 🧊 é', 'gamma newest'],
      )
    }).pipe(Effect.provide(onDisk)),
  )

  it.effect('a page holds every message when they move away between two steps of its read', () =>
    Effect.gen(function* () {
      const { thread } = yield* archivedMonthAgo
      const archive = yield* Effect.flatMap(makeMessageArchive(), Effect.fromOption)
      const store = makeStore({ sql: yield* SqlClient.SqlClient })
      let moved = 0
      const read = Effect.gen(function* () {
        if (moved === 0) moved = (yield* archive.freeze(thread))?.messages ?? 0

        return yield* store.latestMessages({ thread, after: 0, limit: 10 })
      })
      assert.lengthOf(yield* archive.page({ thread, limit: 10 }, read), 3)
      assert.strictEqual(moved, 2)
    }).pipe(Effect.provide(onDisk)),
  )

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
        (yield* kernel.invoke(threadsSearch, { query: 'alpha-cold-marker', thread: fixture.thread })).hits.flatMap(hit =>
          (hit.messages ?? []).map(message => message.id),
        ),
        [fixture.before[0]?.id],
        'a search of that one thread names the moved message',
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsDeletable, {})).threads.map(entry => entry.messages),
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

  it.effect('reads a long thread in pages, so whoever waits is answered in between, and brings every message back', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      const thread = yield* createThread(kernel, { title: 'Long work' })
      yield* Effect.forEach(
        Array.from({ length: 121 }, (_, index) => `message ${index}`),
        text => send(kernel, thread.id, text),
        { discard: true },
      )
      const all = sql`SELECT * FROM messages WHERE thread_id = ${thread.id} ORDER BY seq`
      const before = yield* all
      yield* kernel.invoke(threadsArchive, { thread: thread.id })
      const archive = Option.getOrThrow(yield* makeMessageArchive())
      const reads = yield* statementPlans(sql, archive.freeze(thread.id), statement => /^SELECT id, .*FROM messages/su.test(statement))
      assert.isAtLeast(reads.length, 3, 'more than one read for 120 messages')
      assert.strictEqual(yield* hotMessages(thread.id), 1)
      yield* archive.thaw(thread.id)
      assert.deepStrictEqual(yield* all, before)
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
      yield* kernel.invoke(threadsDelete, { threads: [fixture.thread], confirm: true })
      assert.deepStrictEqual(yield* coldOf(fixture.thread), [])
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(segment), 'a purge deletes the segment with the thread')
    }).pipe(Effect.provide(onDisk)),
  )

  it.effect('a page around a moved message restores the thread before it looks for the message', () =>
    Effect.gen(function* () {
      const { kernel, thread, before } = yield* archivedMonthAgo
      const around = { thread, around: before[0]?.id ?? '' }
      const seqs = Effect.map(kernel.invoke(messagesList, around), page => page.messages.map(message => message.seq))
      const kept = yield* seqs
      assert.include(kept, before[0]?.seq)

      assert.strictEqual((yield* kernel.invoke(threadsArchiveMessages, { apply: true })).messages, 2)
      assert.deepStrictEqual(yield* seqs, kept, 'the same page as before the move')
      assert.deepStrictEqual(yield* coldOf(thread), [])
    }).pipe(Effect.provide(onDisk)),
  )
})
