import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { Clock, Effect } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { inboxGet, inboxMarkRead } from '../src/contracts.ts'
import { makeInboxPlugin } from '../src/index.ts'
import { alice, aliceRef, createThread, database, fixtureKinds, listInbox, notify, startRun, takeUntil, upsertedByKind, watchInbox } from './harness.ts'

// Sixteen simulated days step every timer the kernel holds: the runs timer fiber reads the journal at its poll ceiling
// between waits, so the ceiling is a day here and the jump costs a handful of reads rather than one pass per 30 seconds.
const boot = (autoArchive?: { readonly readHours?: number; readonly unreadDays?: number; readonly failedReadDays?: number }) =>
  makeKernelWithBus([
    threadsPlugin,
    runsPlugin({ timerPollInterval: '1 day' }),
    fixtureKinds(),
    makeInboxPlugin(autoArchive === undefined ? {} : { autoArchive }),
  ])

describe('inbox auto-archive', () => {
  it.effect(
    'archives a read notification after a day and an unread one after a week; an unread failure stays until read and a week old',
    () =>
      Effect.gen(function* () {
        const kernel = yield* boot()
        const thread = yield* createThread(kernel)
        const inbox = yield* watchInbox(kernel)
        yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'read soon' })
        yield* notify(kernel, { participant: aliceRef, title: 'Deploy done', body: 'never read' })
        yield* startRun(kernel, { kind: 'fixture.fail', input: {}, threadId: thread.id })
        yield* takeUntil(inbox.next, upsertedByKind('failed'))
        const items = (yield* listInbox(kernel, { status: 'all' })).items
        const byBody = (body: string) => items.find(item => item.body === body)?.id ?? ''
        const read = byBody('read soon')
        const unread = byBody('never read')
        const failed = items.find(item => item.kind === 'failed')?.id ?? ''
        const archivedAt = (id: string) => Effect.map(kernel.invoke(inboxGet, { id }).pipe(withInvocation(alice)), item => item.archivedAt)
        yield* kernel.invoke(inboxMarkRead, { ids: [read] }).pipe(withInvocation(alice))

        yield* TestClock.adjust('23 hours')
        assert.isNull(yield* archivedAt(read))
        yield* TestClock.adjust('2 hours')
        assert.isNotNull(yield* archivedAt(read))
        assert.isNull(yield* archivedAt(unread))

        yield* TestClock.adjust('7 days')
        assert.isNotNull(yield* archivedAt(unread))
        assert.isNull(yield* archivedAt(failed))

        yield* kernel.invoke(inboxMarkRead, { ids: [failed] }).pipe(withInvocation(alice))
        yield* TestClock.adjust('6 days')
        assert.isNull(yield* archivedAt(failed))
        yield* TestClock.adjust('2 days')
        assert.isNotNull(yield* archivedAt(failed))
      }).pipe(Effect.provide(database)),
    // Sixteen simulated days step every hourly timer the kernel holds: about 6 s here.
    30_000,
  )

  it.effect(
    'archives a row made due straight in the store within the hour of it coming due, with no poke to wake the pass',
    () =>
      Effect.gen(function* () {
        const kernel = yield* boot()
        const sql = yield* SqlClient.SqlClient
        yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'due early' })
        const id = (yield* listInbox(kernel)).items[0]?.id ?? ''
        yield* kernel.invoke(inboxMarkRead, { ids: [id] }).pipe(withInvocation(alice))
        // An hour in, the pass has taken its first look and holds a wait of most of a day: the row is due in 24 h.
        yield* TestClock.adjust('1 hour')
        const now = yield* Clock.currentTimeMillis
        // Another process moves the row's due time (a second installation, a restored backup): the store is written
        // straight, so the pass never sees a poke and only its own capped wait brings it back.
        yield* sql`UPDATE inbox_items SET updated_at = ${now - 3 * 24 * 60 * 60 * 1000} WHERE id = ${id}`
        yield* TestClock.adjust('1 hour')
        assert.isNotNull(
          (yield* kernel.invoke(inboxGet, { id }).pipe(withInvocation(alice))).archivedAt,
          'a row due 24 h ago is archived within the hour, not when its own wait ends',
        )
      }).pipe(Effect.provide(database)),
    // Two simulated hours, one pass each: the read the pass makes is a single query.
    10_000,
  )

  it.effect('a pass that finds no row due writes nothing, so a warm boot never takes the write lock', () =>
    Effect.gen(function* () {
      const statements: Array<string> = []
      const watch: Statement.Transformer = statement =>
        Effect.sync(() => {
          statements.push(statement.compile()[0])
          return statement
        })
      yield* Effect.gen(function* () {
        yield* boot()
        // Two looks: the one a boot takes, and the hourly one the pass comes round for with nothing to archive.
        yield* TestClock.adjust('1 hour')
        yield* TestClock.adjust('1 hour')
      }).pipe(Effect.provideService(Statement.CurrentTransformer, watch))
      assert.isTrue(
        statements.some(sql => sql.includes('FROM inbox_items')),
        'the pass read the inbox, so this test watched it',
      )
      assert.deepStrictEqual(
        statements.filter(sql => /^\s*UPDATE inbox_items/i.test(sql)),
        [],
        'a pass with nothing due wrote: a one-shot boot behind a writer would wait on its lock',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('archives nothing when every age is 0', () =>
    Effect.gen(function* () {
      const kernel = yield* boot({ readHours: 0, unreadDays: 0, failedReadDays: 0 })
      yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'kept' })
      const id = (yield* listInbox(kernel)).items[0]?.id ?? ''
      yield* kernel.invoke(inboxMarkRead, { ids: [id] }).pipe(withInvocation(alice))
      yield* TestClock.adjust('2 days')
      assert.isNull((yield* kernel.invoke(inboxGet, { id }).pipe(withInvocation(alice))).archivedAt)
    }).pipe(Effect.provide(database)),
  )
})
