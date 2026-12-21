import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeReviewStore, reviewMigrations } from '../src/store.ts'

/**
 * A Viewed mark is keyed by the hash of the file's hunks (code viewer slice 4). The stored values already were that
 * hash under the name `fingerprint`, so the migration renames the column in place and every mark keeps its meaning.
 */
describe('the viewed hunk-hash migration', () => {
  it.effect('a mark stored before it reads back under the new key, and a new mark writes it', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'reviews', migrations: reviewMigrations.slice(0, 4) })
      yield* sql`INSERT INTO viewed_files (thread_id, path, fingerprint, viewed_by, viewed_at) VALUES ('t1', 'a.ts', 'h-a', 'ana', 1)`
      const store = yield* makeReviewStore
      assert.deepStrictEqual([...(yield* store.viewedFiles('t1'))], [['a.ts', 'h-a']])
      yield* store.markViewed({ threadId: 't1', files: [{ path: 'b.ts', hunkHash: 'h-b' }], viewed: true, by: 'ana', at: 2 })
      assert.deepStrictEqual([...(yield* store.viewedFiles('t1'))].sort(), [
        ['a.ts', 'h-a'],
        ['b.ts', 'h-b'],
      ])
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )
})
