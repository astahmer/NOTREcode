import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { ThreadSearchIndex } from '../src/search.ts'
import { migrations } from '../src/store.ts'
import { database } from './harness.ts'

const participant = JSON.stringify({ id: 'mirror', kind: 'human', installation: null })

/** A message row written the way the federation mirror writes one: straight into `messages`, with no search entry. */
const mirrored = (sql: SqlClient.SqlClient, seq: number) =>
  sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
    VALUES (${`m-${seq}`}, 't', ${seq}, ${JSON.stringify([{ _tag: 'Text', text: `mirrored ${seq}` }])}, ${participant}, NULL, 'corr', 1000)`

const entryIds = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<{ id: string }>`SELECT id FROM thread_search_entries WHERE kind = 'message' ORDER BY id`, rows => rows.map(row => row.id))

/**
 * Every start scanned every message for a missing search entry: 0.9 s warm and 20-26 s cold on the owner's database
 * (2026-12-19), all of it on the serve's event loop. A start now reads only the messages past the last one it checked.
 */
describe('thread search backfill', () => {
  it.live('indexes the messages past its watermark, their words too, and never rescans the ones before it', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('t', 'Mirrored', NULL, ${participant}, 1000, 1000, NULL)`
      yield* Effect.forEach([1, 2, 3], seq => mirrored(sql, seq), { discard: true })

      yield* ThreadSearchIndex.backfill(sql)
      assert.deepStrictEqual(yield* entryIds(sql), ['m-1', 'm-2', 'm-3'])

      yield* sql`DELETE FROM thread_search_entries WHERE id = 'm-1'`
      yield* mirrored(sql, 4)
      yield* ThreadSearchIndex.backfill(sql)

      assert.deepStrictEqual(yield* entryIds(sql), ['m-2', 'm-3', 'm-4'], 'm-1 sits below the watermark; m-4 is past it')
      const words = yield* sql<{ id: string }>`SELECT e.id FROM thread_search_words JOIN thread_search_entries e ON e.rowid = thread_search_words.rowid
        WHERE thread_search_words MATCH 'mirrored' AND e.kind = 'message' ORDER BY e.id`
      assert.deepStrictEqual(
        words.map(row => row.id),
        ['m-2', 'm-3', 'm-4'],
        'the words follow each entry the moment it is written or deleted, not at the next start',
      )
    }).pipe(Effect.provide(database)),
  )
})
