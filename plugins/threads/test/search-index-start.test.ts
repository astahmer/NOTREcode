import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { ThreadSearchIndex } from '../src/search.ts'
import { database } from './harness.ts'

/**
 * Every kernel start checks the FTS mirror for entries it misses. `entry_id` is UNINDEXED in FTS5, so a correlated
 * `NOT EXISTS (… WHERE entry_id = entry.id)` scanned the whole mirror once per entry: 27 s on the owner's 12 442 entries
 * (2026-12-19), paid by every one-shot CLI command that boots a kernel, `notre fleet run` included.
 */
const entries = 8_000

describe('thread search index at start', () => {
  it.live(
    'checks a complete index of thousands of entries in well under a second, and still backfills the one it misses',
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE thread_search_entries (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL)`
        yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${entries})
          INSERT INTO thread_search_entries (id, thread_id, kind, text) SELECT 'm-' || i, 't-' || (i % 50), 'message', 'entry number ' || i FROM n`
        assert.isTrue(yield* ThreadSearchIndex.prepare(sql), 'the first start builds the mirror')

        const started = yield* Clock.currentTimeMillis
        assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
        const took = (yield* Clock.currentTimeMillis) - started
        assert.isBelow(took, 1_000, `a start over a complete index of ${entries} entries took ${took} ms`)

        yield* sql`DELETE FROM threads_search_fts WHERE entry_id = 'm-42'`
        yield* sql`INSERT INTO threads_search_fts (entry_id, thread_id, kind, text) VALUES ('gone', 't-1', 'message', 'orphan')`
        assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
        const counted = yield* sql<{ count: number }>`SELECT count(*) AS count FROM threads_search_fts`
        assert.deepStrictEqual(counted, [{ count: entries }], 'the missing entry is back and the orphan is gone')
        assert.lengthOf(yield* sql`SELECT 1 FROM threads_search_fts WHERE entry_id = 'm-42'`, 1)
      }).pipe(Effect.provide(database)),
    60_000,
  )
})
