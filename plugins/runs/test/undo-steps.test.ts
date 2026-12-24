import { assert, describe, it } from '@effect/vitest'
import { migrate, type Migration } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Effect, Exit, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeJournal, migrations } from '../src/journal.ts'
import { bootKernel, platform, scratch } from './fixtures.ts'

const undoSteps = '025-run-undo-steps'
const at = migrations.findIndex(each => each.id === undoSteps)
const earlier = migrations.slice(0, at)

const open = (db: string) => Effect.map(Layer.build(SqlitePlatform.node({ filename: db })), services => Context.get(services, SqlClient.SqlClient))

/** Stored the way every server writes a step: the ones before the side table know nothing about it. */
const writeStep = (sql: SqlClient.SqlClient, step: { readonly run: string; readonly name: string; readonly undo: boolean }) =>
  sql`INSERT INTO run_activities (run_id, name, result, epoch, committed_at, compensable) VALUES (${step.run}, ${step.name}, '{}', 1, 1, ${step.undo ? 1 : 0})`

const writeRuns = (sql: SqlClient.SqlClient, options: { readonly count: number; readonly state: string; readonly prefix: string }) =>
  sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${options.count})
      INSERT INTO runs (run_id, kind, input, snapshot, state, pin_identity, pin_plugins, created_at, updated_at)
      SELECT ${options.prefix} || i, 'fixture', '{}', '{}', ${options.state}, 'pin', '[]', i, i FROM n`

/** What the table must hold, read from the stored steps themselves. */
const declared = (sql: SqlClient.SqlClient) => sql`SELECT run_id, name FROM run_activities WHERE compensable = 1 ORDER BY run_id, name`
const kept = (sql: SqlClient.SqlClient) => sql`SELECT run_id, name FROM run_undo_steps ORDER BY run_id, name`

/** The fill, stopped as a crash would stop it once it has passed the first `after` runs. */
const cutAfter = (migration: Migration, after: number): Migration => {
  const { batches } = migration
  assert.isDefined(batches)
  if (batches === undefined) return migration

  return { ...migration, batches: { ...batches, rewrite: rows => (rows.after >= after ? Effect.die('the server stopped') : batches.rewrite(rows)) } }
}

describe('the steps that declared an undo', () => {
  // A row missing from a half-filled table must never read as "nothing to undo".
  // Live clock: the fill pauses between two ranges.
  it.live('a start cut off halfway through the fill: the next start fills the rest before recovery can ask', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const sql = yield* open(db)
      const older = yield* open(db)
      const migrating = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, sql)
      yield* migrating(migrate({ plugin: 'runs', migrations: earlier }))
      yield* writeRuns(sql, { count: 250, state: 'failed', prefix: 'failed-' })
      yield* writeRuns(sql, { count: 10, state: 'completed', prefix: 'done-' })
      yield* writeStep(sql, { run: 'failed-5', name: 'early', undo: true })
      yield* writeStep(sql, { run: 'failed-6', name: 'no undo', undo: false })
      yield* writeStep(sql, { run: 'failed-240', name: 'late', undo: true })
      yield* writeStep(sql, { run: 'done-3', name: 'over for good', undo: true })

      const fill = migrations[at]
      assert.isDefined(fill)
      if (fill === undefined) return
      const stopped = yield* Effect.exit(migrating(migrate({ plugin: 'runs', migrations: [...earlier, cutAfter(fill, 100)] })))
      assert.isTrue(Exit.isFailure(stopped))
      assert.deepStrictEqual(yield* kept(sql), [{ run_id: 'failed-5', name: 'early' }])
      // The server being replaced still runs, and writes to a run the fill has already passed.
      yield* writeStep(older, { run: 'failed-7', name: 'written by the old server', undo: true })

      yield* bootKernel({ db })
      const journal = yield* migrating(makeJournal({ onEvent: Effect.void, onSignal: Effect.void }))
      const undecided = yield* journal.undecidedSagas()
      assert.deepStrictEqual(undecided.map(run => run.run_id).toSorted(), ['failed-240', 'failed-5', 'failed-7'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('stay right through every way a stored step changes', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const sql = yield* open(db)
      yield* Effect.provideService(migrate({ plugin: 'runs', migrations }), SqlClient.SqlClient, sql)
      const follows = Effect.fn(function* (change: string, write: Effect.Effect<unknown, unknown>, count: number) {
        yield* write
        const now = yield* kept(sql)
        assert.deepStrictEqual(now, yield* declared(sql), change)
        assert.lengthOf(now, count, change)
      })

      yield* follows('added', writeStep(sql, { run: 'a', name: 'one', undo: true }), 1)
      yield* follows('added without an undo', writeStep(sql, { run: 'a', name: 'two', undo: false }), 1)
      yield* follows('declares one later', sql`UPDATE run_activities SET compensable = 1 WHERE name = 'two'`, 2)
      yield* follows('declares none any more', sql`UPDATE run_activities SET compensable = 0 WHERE name = 'two'`, 1)
      yield* follows('moved to another run', sql`UPDATE run_activities SET run_id = 'b' WHERE name = 'one'`, 1)
      yield* follows('renamed', sql`UPDATE run_activities SET name = 'uno' WHERE name = 'one'`, 1)
      yield* follows(
        'copied to a new run',
        sql`INSERT INTO run_activities SELECT 'c', name, result, epoch, committed_at, compensable FROM run_activities WHERE run_id = 'b'`,
        2,
      )
      yield* follows('its result archived', sql`UPDATE run_activities SET result = 'cold'`, 2)
      yield* follows('deleted', sql`DELETE FROM run_activities WHERE run_id = 'b'`, 1)
      yield* follows('put back from the archive', writeStep(sql, { run: 'b', name: 'uno', undo: true }), 2)
      yield* follows('all deleted', sql`DELETE FROM run_activities`, 0)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
