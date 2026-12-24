import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { migrate, rewriteInBatches } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Effect, Exit, Fiber, FileSystem, Layer, Path, Ref } from 'effect'
import { SqlClient } from 'effect/sql'

const openTwice = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'batches.db')
  const migrating = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
  const other = Context.get(yield* Layer.build(SqlitePlatform.node({ filename, busyWait: '150 millis' })), SqlClient.SqlClient)
  yield* migrating`CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)`
  yield* migrating`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200) INSERT INTO items (id) SELECT i FROM n`

  return { migrating, other }
})

const labelled = (sql: SqlClient.SqlClient) => sql<{ readonly count: number }>`SELECT count(*) AS count FROM items WHERE label = 'done'`

describe('rewriteInBatches', () => {
  // Live clock: the pause between batches is a real sleep.
  // 2026-12-20: one CREATE INDEX over 260k messages held the write lock 20-37 s while the old serve drained.
  it.live('rewrites the table one rowid range per transaction and records the migration once', () =>
    Effect.gen(function* () {
      const { migrating } = yield* openTwice
      const ranges = yield* Ref.make<ReadonlyArray<string>>([])
      const migration = rewriteInBatches({
        id: '001-label',
        table: 'items',
        prepare: Effect.asVoid(migrating`ALTER TABLE items ADD COLUMN extra TEXT`),
        rewrite: rows =>
          Ref.update(ranges, seen => [...seen, `${rows.after}-${rows.upTo}`]).pipe(
            Effect.andThen(migrating`UPDATE items SET label = 'done' WHERE rowid > ${rows.after} AND rowid <= ${rows.upTo}`),
            Effect.asVoid,
          ),
      })
      const applied = yield* migrate({ plugin: 'batches', migrations: [migration] }).pipe(Effect.provideService(SqlClient.SqlClient, migrating))
      const again = yield* migrate({ plugin: 'batches', migrations: [migration] }).pipe(Effect.provideService(SqlClient.SqlClient, migrating))
      assert.deepStrictEqual(applied, ['001-label'])
      assert.deepStrictEqual(again, [])
      assert.deepStrictEqual(yield* Ref.get(ranges), ['0-500', '500-1000', '1000-1200'])
      assert.strictEqual((yield* labelled(migrating))[0]?.count, 1200)
      assert.deepStrictEqual(yield* migrating`SELECT * FROM _migration_cursors`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a start that failed partway resumes after the last committed range, without preparing again', () =>
    Effect.gen(function* () {
      const { migrating } = yield* openTwice
      const prepared = yield* Ref.make(0)
      const failOnce = yield* Ref.make(true)
      const migration = rewriteInBatches({
        id: '001-label',
        table: 'items',
        prepare: Ref.update(prepared, count => count + 1),
        rewrite: rows =>
          Effect.gen(function* () {
            yield* migrating`UPDATE items SET label = 'done' WHERE rowid > ${rows.after} AND rowid <= ${rows.upTo}`
            if (rows.after === 500 && (yield* Ref.getAndSet(failOnce, false))) yield* migrating`SELECT * FROM absent_table`
          }),
      })
      const failed = yield* Effect.exit(migrate({ plugin: 'batches', migrations: [migration] }).pipe(Effect.provideService(SqlClient.SqlClient, migrating)))
      assert.isTrue(Exit.isFailure(failed))
      assert.strictEqual((yield* labelled(migrating))[0]?.count, 500)
      yield* migrate({ plugin: 'batches', migrations: [migration] }).pipe(Effect.provideService(SqlClient.SqlClient, migrating))
      assert.strictEqual(yield* Ref.get(prepared), 1)
      assert.strictEqual((yield* labelled(migrating))[0]?.count, 1200)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Two starts at once (a server and its successor, or a command beside them) take turns: a fill that adds would count twice.
  it.live('rewrites each row once when two processes start the same rewrite', () =>
    Effect.gen(function* () {
      const { migrating, other } = yield* openTwice
      const start = (sql: SqlClient.SqlClient) =>
        migrate({
          plugin: 'batches',
          migrations: [
            rewriteInBatches({
              id: '001-label',
              table: 'items',
              rewrite: rows => Effect.asVoid(sql`UPDATE items SET label = coalesce(label, '') || 'x' WHERE rowid > ${rows.after} AND rowid <= ${rows.upTo}`),
            }),
          ],
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      const applied = yield* Effect.all([start(migrating), start(other)], { concurrency: 2 })
      assert.deepStrictEqual(applied.flat(), ['001-label'])
      assert.deepStrictEqual(yield* migrating`SELECT label, count(*) AS count FROM items GROUP BY label`, [{ label: 'x', count: 1200 }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('reads each range ahead while another process can still write', () =>
    Effect.gen(function* () {
      const { migrating, other } = yield* openTwice
      const read = yield* Ref.make<ReadonlyArray<string>>([])
      const migration = rewriteInBatches({
        id: '001-label',
        table: 'items',
        readAhead: rows =>
          Effect.andThen(
            Ref.update(read, seen => [...seen, `${rows.after}-${rows.upTo}`]),
            Effect.asVoid(other`UPDATE items SET label = 'read' WHERE rowid = ${rows.after + 1}`),
          ),
        rewrite: rows => Effect.asVoid(migrating`UPDATE items SET label = 'done' WHERE rowid > ${rows.after} AND rowid <= ${rows.upTo}`),
      })
      yield* migrate({ plugin: 'batches', migrations: [migration] }).pipe(Effect.provideService(SqlClient.SqlClient, migrating))
      assert.deepStrictEqual((yield* Ref.get(read)).slice(0, 3), ['0-500', '500-1000', '1000-1500'])
      assert.strictEqual((yield* labelled(migrating))[0]?.count, 1200)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Real time: the other connection's write must land between two batches, while the migration as a whole takes longer
  // than that writer is willing to wait.
  it.live('another connection writes between two batches of a rewrite longer than its busy wait', () =>
    Effect.gen(function* () {
      const { migrating, other } = yield* openTwice
      const written = yield* Ref.make<Fiber.Fiber<unknown, unknown> | undefined>(undefined)
      const migration = rewriteInBatches({
        id: '001-slow',
        table: 'items',
        batchSize: 300,
        rewrite: rows =>
          Effect.gen(function* () {
            yield* migrating`UPDATE items SET label = 'done' WHERE rowid > ${rows.after} AND rowid <= ${rows.upTo}`
            if (rows.after === 0) yield* Ref.set(written, yield* Effect.forkChild(other`INSERT INTO items (id, label) VALUES (1201, 'other')`))
            // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the batch must hold the write lock for real time
            yield* Effect.sleep('80 millis')
          }),
      })
      yield* migrate({ plugin: 'batches', migrations: [migration] }).pipe(Effect.provideService(SqlClient.SqlClient, migrating))
      const writer = yield* Ref.get(written)
      assert.isDefined(writer)
      if (writer === undefined) return
      assert.isTrue(Exit.isSuccess(yield* Fiber.await(writer)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
