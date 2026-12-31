import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { withDatabaseFile } from '@notrecode/storage-test/database'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import {
  messagesList,
  messagesSend,
  threadsArchive,
  threadsCreate,
  threadsCreateTemporary,
  threadsGet,
  threadsList,
  threadsDelete,
  threadsDeletable,
  threadsRename,
  threadsSearch,
} from '@notrecode/threads/contracts'
import { threadsAtWork } from '@notrecode/threads/at-work'
import { ThreadTitleChanged } from '@notrecode/threads/follow-contracts'
import { threadsCounts, threadsPlacementFacts } from '@notrecode/threads/facts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { alice, agent, database, watchCounts, watchThreads } from './harness.ts'

const createTemp = (kernel: KernelShape, title = 'Temporary title') => kernel.invoke(threadsCreateTemporary, { title }).pipe(withInvocation(alice))

describe('temporary threads', () => {
  it('are created only through the internal operation: threads.create has no temporary input', () => {
    const document = JSON.stringify(Schema.toJsonSchemaDocument(threadsCreate.input).schema)
    assert.notInclude(document, '"temporary":')
    assert.isUndefined(threadsCreateTemporary.exposure)
  })

  it.effect('are readable by id but absent from lists, counts, search and watch events', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const real = yield* kernel.invoke(threadsCreate, { title: 'A real thread' }).pipe(withInvocation(alice))
      const watch = yield* watchThreads(kernel, {})
      assert.deepStrictEqual(watch.first._tag === 'Snapshot' ? watch.first.threads.map(thread => thread.id) : [], [real.id])
      const temp = yield* createTemp(kernel, 'Temporary title')
      assert.strictEqual(temp.temporary, true)
      yield* kernel.invoke(messagesSend, { thread: temp.id, parts: [{ _tag: 'Text', text: 'hidden message text' }] }).pipe(withInvocation(agent))
      yield* kernel.invoke(messagesSend, { thread: real.id, parts: [{ _tag: 'Text', text: 'visible' }] }).pipe(withInvocation(alice))
      const event = yield* watch.next
      assert.strictEqual(event._tag, 'Upserted')
      assert.strictEqual(event._tag === 'Upserted' ? event.thread.id : '', real.id)

      const listed = yield* kernel.invoke(threadsList, {})
      assert.deepStrictEqual(
        listed.threads.map(thread => thread.id),
        [real.id],
      )
      const withArchived = yield* kernel.invoke(threadsList, { includeArchived: true })
      assert.deepStrictEqual(
        withArchived.threads.map(thread => thread.id),
        [real.id],
      )

      const counts = yield* kernel.invoke(threadsCounts, {})
      assert.strictEqual(counts.all, 1)
      assert.strictEqual(counts.archived, 0)
      const counted = yield* watchCounts(kernel, alice)
      assert.strictEqual(counted.first.all, 1)
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsPlacementFacts, {})).facts.map(fact => fact.thread),
        [real.id],
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsAtWork, {})).groups.flatMap(group => group.rows.map(row => row.id)),
        [],
      )

      const byId = yield* kernel.invoke(threadsSearch, { query: temp.id })
      assert.deepStrictEqual(byId.hits, [])
      const byTitle = yield* kernel.invoke(threadsSearch, { query: 'Temporary title' })
      assert.deepStrictEqual(byTitle.hits, [])
      const byMessage = yield* kernel.invoke(threadsSearch, { query: 'hidden message text' })
      assert.deepStrictEqual(byMessage.hits, [])
      const insideTemp = yield* kernel.invoke(threadsSearch, { query: 'hidden', thread: temp.id })
      assert.deepStrictEqual(insideTemp.hits, [])

      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: temp.id })).title, 'Temporary title')
      assert.deepStrictEqual(
        (yield* kernel.invoke(messagesList, { thread: temp.id })).messages.map(message => message.parts),
        [[{ _tag: 'Text', text: 'hidden message text' }]],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a purged temporary thread leaves no visible list or purge preview', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const temp = yield* createTemp(kernel, 'Hidden purge')
      yield* kernel.invoke(threadsArchive, { thread: temp.id }).pipe(withInvocation(alice))
      const preview = yield* kernel.invoke(threadsDeletable, { olderThanDays: 0 })
      assert.notInclude(
        preview.threads.map(entry => entry.thread.id),
        temp.id,
      )
      const purged = yield* kernel.invoke(threadsDelete, { threads: [temp.id], confirm: true })
      assert.deepStrictEqual(purged.purged, [temp.id])
      assert.deepStrictEqual(purged.skipped, [])
      assert.isUndefined(purged.warning)
      assert.isUndefined(purged.preview)
      const missing = yield* kernel.invoke(threadsGet, { thread: temp.id }).pipe(Effect.flip)
      assert.strictEqual(missing._tag, 'ThreadNotFound')
      assert.deepStrictEqual((yield* kernel.invoke(threadsList, { includeArchived: true })).threads, [])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a reload keeps a temporary thread a live turn is using', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const temp = yield* createTemp(kernel, 'In use')
      yield* kernel.reload([threadsPlugin])
      const kept = yield* kernel.invoke(threadsGet, { thread: temp.id })
      assert.strictEqual(kept.temporary, true)
      assert.strictEqual(kept.title, 'In use')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a temporary thread left by a stopped process is removed at the next start', () =>
    withDatabaseFile('threads-temp-crash.db', filename =>
      Effect.gen(function* () {
        const sql = yield* Layer.build(SqlitePlatform.node({ filename }))
        const first = yield* makeKernelWithBus([threadsPlugin]).pipe(Effect.provideContext(sql))
        const temp = yield* createTemp(first, 'Left behind')
        assert.strictEqual((yield* first.invoke(threadsGet, { thread: temp.id })).temporary, true)
        const second = yield* makeKernelWithBus([threadsPlugin]).pipe(Effect.provideContext(sql))
        const missing = yield* second.invoke(threadsGet, { thread: temp.id }).pipe(Effect.flip)
        assert.strictEqual(missing._tag, 'ThreadNotFound')
        assert.deepStrictEqual((yield* second.invoke(threadsList, {})).threads, [])
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('threads.rename with expectedTitle', () => {
  it.effect('writes only while the title matches, keeps updated_at and updates search', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Zebra original' }).pipe(withInvocation(alice))
      const before = yield* kernel.invoke(threadsGet, { thread: thread.id })
      yield* TestClock.adjust('10 seconds')

      const renamed = yield* kernel
        .invoke(threadsRename, { thread: thread.id, title: 'Matching title', expectedTitle: 'Zebra original' })
        .pipe(withInvocation(alice))
      assert.strictEqual(renamed.title, 'Matching title')
      assert.strictEqual(renamed.updatedAt, before.updatedAt)
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Matching title')
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsSearch, { query: 'Matching title' })).hits.map(hit => hit.thread.id),
        [thread.id],
      )
      assert.deepStrictEqual((yield* kernel.invoke(threadsSearch, { query: 'Zebra' })).hits, [])

      const failed = yield* kernel
        .invoke(threadsRename, { thread: thread.id, title: 'Wrong writer', expectedTitle: 'Zebra original' })
        .pipe(withInvocation(alice), Effect.flip)
      assert.strictEqual(failed._tag, 'ThreadTitleChanged')
      assert.instanceOf(failed, ThreadTitleChanged)
      assert.strictEqual(failed._tag === 'ThreadTitleChanged' ? failed.title : '', 'Matching title')
      const unchanged = yield* kernel.invoke(threadsGet, { thread: thread.id })
      assert.strictEqual(unchanged.title, 'Matching title')
      assert.strictEqual(unchanged.updatedAt, before.updatedAt)
      assert.deepStrictEqual((yield* kernel.invoke(threadsSearch, { query: 'Wrong writer' })).hits, [])
    }).pipe(Effect.provide(database)),
  )

  it.effect('still refuses archived and missing threads, and without expectedTitle updated_at moves', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Original title' }).pipe(withInvocation(alice))
      const archived = yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(withInvocation(alice))
      assert.isNotNull(archived.archivedAt)
      const refused = yield* kernel
        .invoke(threadsRename, { thread: thread.id, title: 'Archived rename', expectedTitle: 'Original title' })
        .pipe(withInvocation(alice), Effect.flip)
      assert.strictEqual(refused._tag, 'ThreadArchived')

      const missing = yield* kernel
        .invoke(threadsRename, { thread: 'not-a-thread', title: 'Nope', expectedTitle: 'Original title' })
        .pipe(withInvocation(alice), Effect.flip)
      assert.strictEqual(missing._tag, 'ThreadNotFound')

      const live = yield* kernel.invoke(threadsCreate, { title: 'First name' }).pipe(withInvocation(alice))
      const before = yield* kernel.invoke(threadsGet, { thread: live.id })
      yield* TestClock.adjust('10 seconds')
      const normal = yield* kernel.invoke(threadsRename, { thread: live.id, title: 'Second name' }).pipe(withInvocation(alice))
      assert.isAbove(normal.updatedAt, before.updatedAt)
      assert.strictEqual(normal.title, 'Second name')
    }).pipe(Effect.provide(database)),
  )
})
