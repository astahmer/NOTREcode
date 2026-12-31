import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'

import { migrate } from '@notrecode/storage'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { threadsGet, threadsList, threadsSearch, threadsTurns } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { migrations } from '../src/store.ts'
import { createThread, database, send } from './harness.ts'

const legacyMigration = () => {
  const [first] = migrations
  if (!first) throw new Error('expected the 001 threads migration')
  return first
}

const participant = JSON.stringify({ id: 'old', kind: 'human', installation: null })
const parts = (texts: ReadonlyArray<string>) => JSON.stringify(texts.map(text => ({ _tag: 'Text', text })))

/** A database written by the first release: only 001 applied, no search entries, no fork columns. */
const legacyDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'threads', migrations: [legacyMigration()] })
  yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
    VALUES ('legacy', 'Legacy thread', 'web', ${participant}, 1000, 1000, NULL)`
  yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
    VALUES ('legacy-m1', 'legacy', 1, ${parts(['legacy message about the login'])}, ${participant}, NULL, 'corr-old', 1000)`
  yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
    VALUES ('legacy-m2', 'legacy', 2, ${parts(['alpha', 'beta'])}, ${participant}, NULL, 'corr-old', 1000)`
})

describe('threads migrations', () => {
  it.live('an existing 001 database is upgraded in place: fork columns, search backfill, pagination', () =>
    Effect.gen(function* () {
      yield* legacyDatabase
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient

      const thread = yield* kernel.invoke(threadsGet, { thread: 'legacy' })
      assert.strictEqual(thread.title, 'Legacy thread')
      assert.deepStrictEqual([thread.forkedFrom, thread.importedFrom], [null, null], '002 added the columns with null')
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsList, {})).threads.map(listed => listed.id),
        ['legacy'],
      )

      // 003 backfilled a search entry for each message's Text parts.
      const hits = (yield* kernel.invoke(threadsSearch, { query: 'login' })).hits
      assert.deepStrictEqual(
        hits.map(hit => hit.thread.id),
        ['legacy'],
      )
      assert.strictEqual(hits[0]?.matches, 1)
      assert.include(hits[0]?.snippet ?? '', 'legacy message about the login')
      assert.strictEqual((yield* kernel.invoke(threadsSearch, { query: 'alpha beta' })).hits[0]?.matches, 1, 'the Text parts of one message are one entry')

      const applied = yield* sql<{ readonly id: string }>`SELECT id FROM _migrations WHERE plugin = 'threads' ORDER BY id`
      assert.deepStrictEqual(
        applied.map(row => row.id),
        [
          '001-threads-messages',
          '002-threads-fork-import',
          '003-threads-search',
          '004-threads-links',
          '005-messages-chain',
          '006-messages-by-correlation',
          '007-thread-seen',
          '008-thread-marks',
          '009-projects',
          '010-thread-folder',
          '011-project-position',
          '012-thread-purges',
          '013-messages-model-changes',
          '013-project-image',
          '014-thread-search-backfill',
          '015-thread-cold-messages',
          '016-threads-by-creator',
          '017-message-once',
          '018-threads-one-update-index',
          '021-message-marks',
          '022-thread-turns',
          '023-card-and-subagent-marks',
          '024-thread-turn-work',
          '027-turn-authors',
          '028-thread-newest-seq',
          '029-thread-turn-spans',
          '030-thread-search-inserted',
          '031-thread-shared',
          '032-thread-purging',
          '033-thread-purges-origin',
          '034-thread-parents-kept',
          '035-thread-temporary',
          '036-quote-marks',
          '037-thread-cold-shown-words',
          '038-project-pin-archive',
          '038-thread-folders',
          '038-thread-marks-order',
          '039-extension-marks',
        ],
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('turns kept before 024 are worked out again, with how the work after them went on', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations: migrations.filter(migration => migration.id < '024') })
      const bot = JSON.stringify({ id: 'bot', kind: 'agent', installation: null })
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('kept', 'Kept', 'web', ${participant}, 1000, 1000, NULL)`
      yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
        VALUES ('k1', 'kept', 1, ${parts(['Ask'])}, ${participant}, NULL, 'c1', 1000), ('k2', 'kept', 2, ${parts(['Done'])}, ${bot}, NULL, 'c2', 2000)`
      // What the server before 024 writes, also while it drains on a file that has 024 already.
      const keptBefore = Effect.andThen(
        sql`INSERT OR REPLACE INTO thread_turns (thread_id, seq, id, at, label, preview, tools, failed) VALUES ('kept', 1, 'k1', 1000, 'Ask', 'Done', '[]', 0)`,
        sql`INSERT OR REPLACE INTO thread_turn_reads (thread_id, read_to) VALUES ('kept', 2)`,
      )
      yield* keptBefore

      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const works = Effect.map(kernel.invoke(threadsTurns, { thread: 'kept' }), answer => answer.turns.map(turn => [turn.label, turn.work]))
      const expected = [['Ask', { seq: 2, until: 2000, messages: 1, failures: 0, edits: 0, last: 'Done' }]]
      assert.deepStrictEqual(yield* works, expected)
      yield* keptBefore
      assert.deepStrictEqual(yield* works, expected, 'also when the server that still drains kept them after the migration')
    }).pipe(Effect.provide(database)),
  )

  it.live('a second generation keeps the data and never duplicates search entries', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Stable' })
      yield* send(kernel, thread.id, 'stable message')
      const before = (yield* kernel.invoke(threadsSearch, { query: 'stable' })).hits
      assert.deepStrictEqual([before.length, before[0]?.matches], [1, 2], 'the title and the message are two entries')

      yield* kernel.reload([threadsPlugin])
      const after = (yield* kernel.invoke(threadsSearch, { query: 'stable' })).hits
      assert.deepStrictEqual(after, before, 'restarting neither drops nor duplicates an entry')
      assert.strictEqual((yield* kernel.invoke(threadsList, {})).threads.length, 1)
    }).pipe(Effect.provide(database)),
  )
})
