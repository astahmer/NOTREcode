import { Effect, Exit, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { migrate, type Migration, transaction } from './index.ts'

/**
 * An implementation broke the driver contract outright: the case fails with what it saw, so a driver that is not
 * substitutable is named rather than silently counted as agreeing.
 */
class StorageContractBreach extends Schema.TaggedError<StorageContractBreach>()('StorageContractBreach', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const expect = (condition: boolean, message: string): Effect.Effect<void, StorageContractBreach> =>
  condition
    ? Effect.void
    : Effect.fail(
        new StorageContractBreach({
          message,
          hint: 'Make the driver honour what @notrecode/storage documents; the SQLite driver shows the expected value.',
        }),
      )

/**
 * One scenario every driver must satisfy on a fresh database. `run` fails (or dies) when the driver breaks the contract
 * outright; otherwise it returns an observation, and every driver must observe the same value.
 */
export interface StorageCase {
  readonly name: string
  readonly run: (sql: SqlClient.SqlClient) => Effect.Effect<Schema.Json, unknown, Scope.Scope>
}

const Row = Schema.Struct({
  id: Schema.Number,
  label: Schema.NullOr(Schema.String),
  amount: Schema.NullOr(Schema.Number),
  bytes: Schema.NullOr(Schema.Uint8Array),
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))

const createTable = (sql: SqlClient.SqlClient) =>
  sql`CREATE TABLE IF NOT EXISTS conformance_items (id INTEGER PRIMARY KEY, label TEXT, amount REAL, bytes BLOB)`.pipe(Effect.asVoid)

/**
 * A two-migration batch on a table of its own, for the cases that need a batch to stop partway: 001 creates the table
 * without `IF NOT EXISTS`, so applying it a second time fails loudly instead of hiding a retry that ran it twice,
 * and 002 writes a row before running a statement no schema can run (unless `repair` keeps it to the row). Disposable:
 * the table belongs to no plugin, and every case runs on a database its caller opened fresh.
 */
const migrationBatch = (sql: SqlClient.SqlClient, options: { readonly repair: boolean }): ReadonlyArray<Migration> => [
  {
    id: '001-table',
    run: sql`CREATE TABLE conformance_migrations (id INTEGER PRIMARY KEY, label TEXT)`.pipe(Effect.asVoid),
  },
  {
    id: '002-row',
    run: options.repair
      ? sql`INSERT INTO conformance_migrations (id, label) VALUES (${1}, ${'applied'})`.pipe(Effect.asVoid)
      : sql`INSERT INTO conformance_migrations (id, label) VALUES (${1}, ${'applied'})`.pipe(
          Effect.andThen(sql`INSERT INTO conformance_absent (id) VALUES (${1})`),
          Effect.asVoid,
        ),
  },
]

/**
 * What every driver behind `@notrecode/storage` must do the same, because plugins write one SQL dialect and rely on
 * migrations, transactions and value types behaving identically: the SQLite drivers (Node, Bun, Durable Objects), an
 * in-memory driver, or a third party's. Run the cases on each driver and require the same observation from all.
 */
export const sqlStorageCases: ReadonlyArray<StorageCase> = [
  {
    name: 'migrations apply once and are recorded',
    run: sql =>
      Effect.gen(function* () {
        const migrations = [{ id: '001-items', run: createTable(sql) }]
        const first = yield* migrate({ plugin: 'conformance', migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
        const second = yield* migrate({ plugin: 'conformance', migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql))

        return { first, second }
      }),
  },
  {
    name: 'a failed migration rolls back alone, and the repaired retry applies only it',
    run: sql =>
      Effect.gen(function* () {
        const failed = yield* Effect.exit(
          migrate({ plugin: 'conformance-batch', migrations: migrationBatch(sql, { repair: false }) }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        )
        yield* expect(Exit.isFailure(failed), 'a batch whose second migration failed reported that it succeeded')
        // Each migration commits on its own, so a booting serve holds the write lock for one at a time: 001 stays applied,
        // and the row 002 wrote before it failed is gone with it.
        const table = yield* Effect.exit(sql`SELECT id, label FROM conformance_migrations`)
        yield* expect(Exit.isSuccess(table), "the first migration's table was rolled back with the second one")
        yield* expect(Exit.isSuccess(table) && table.value.length === 0, 'the failed migration left the row it wrote behind')
        const ledger = yield* sql<{ readonly id: string }>`SELECT id FROM _migrations WHERE plugin = ${'conformance-batch'}`
        yield* expect(
          ledger.length === 1 && ledger[0]?.id === '001-table',
          `the failed batch recorded ${ledger.map(row => row.id).join(', ') || 'nothing'} instead of 001-table alone`,
        )
        // 001 has no `IF NOT EXISTS`: a retry that ran it again would fail here.
        const repaired = migrationBatch(sql, { repair: true })
        const applied = yield* migrate({ plugin: 'conformance-batch', migrations: repaired }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
        yield* expect(applied.length === 1 && applied[0] === '002-row', `the retry applied ${applied.join(', ') || 'none'} instead of 002-row alone`)
        const rows = yield* sql`SELECT id FROM conformance_migrations`
        yield* expect(rows.length === 1, `the repaired batch left ${rows.length} rows in its table instead of the one it writes`)
        const retries = []
        for (let retry = 0; retry < 2; retry++) {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each retry must see the one before it
          retries.push(yield* migrate({ plugin: 'conformance-batch', migrations: repaired }).pipe(Effect.provideService(SqlClient.SqlClient, sql)))
        }
        yield* expect(
          retries.every(retry => retry.length === 0),
          `a batch already applied ran again on retry (${retries.flat().join(', ') || 'nothing'})`,
        )
        const recorded = yield* sql`SELECT id FROM _migrations WHERE plugin = ${'conformance-batch'}`

        return {
          failed: Exit.isFailure(failed),
          table: Exit.isSuccess(table),
          ledger: ledger.length,
          applied,
          rows: rows.length,
          retries,
          recorded: recorded.length,
        }
      }),
  },
  {
    name: 'integers, reals, unicode text, blobs and nulls round-trip',
    run: sql =>
      Effect.gen(function* () {
        yield* createTable(sql)
        const bytes = Uint8Array.of(0, 1, 127, 128, 255)
        yield* sql`INSERT INTO conformance_items (id, label, amount, bytes) VALUES (${9_007_199_254_740_991}, ${'héllo ✓ 日本'}, ${1.5}, ${bytes})`
        yield* sql`INSERT INTO conformance_items (id, label, amount, bytes) VALUES (${2}, ${null}, ${null}, ${null})`
        const rows = yield* decodeRows(yield* sql`SELECT id, label, amount, bytes FROM conformance_items ORDER BY id`)

        return rows.map(row => ({ id: row.id, label: row.label, amount: row.amount, bytes: row.bytes === null ? null : [...row.bytes] }))
      }),
  },
  {
    name: 'a failed transaction rolls everything back',
    run: sql =>
      Effect.gen(function* () {
        yield* createTable(sql)
        const exit = yield* Effect.exit(
          transaction(Effect.andThen(sql`INSERT INTO conformance_items (id, label) VALUES (${1}, ${'kept?'})`, Effect.fail('abort'))).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
        )
        yield* expect(Exit.isFailure(exit), 'the transaction did not fail')

        return (yield* sql`SELECT id FROM conformance_items`).length
      }),
  },
  {
    name: 'INSERT … RETURNING reports the new row',
    run: sql =>
      Effect.gen(function* () {
        yield* createTable(sql)
        const rows = yield* sql`INSERT INTO conformance_items (label) VALUES (${'returned'}) RETURNING id, label`

        return rows.length
      }),
  },
  {
    name: 'foreign keys are enforced',
    run: sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE IF NOT EXISTS conformance_parents (id INTEGER PRIMARY KEY)`
        yield* sql`CREATE TABLE IF NOT EXISTS conformance_children (id INTEGER PRIMARY KEY, parent INTEGER NOT NULL REFERENCES conformance_parents(id))`
        const exit = yield* Effect.exit(sql`INSERT INTO conformance_children (id, parent) VALUES (${1}, ${42})`)

        return Exit.isFailure(exit)
      }),
  },
]
