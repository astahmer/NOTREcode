import { Clock, Context, Duration, Effect, type Layer, type Redacted, Schema } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import type { SqlError } from 'effect/sql/SqlError'
import type { LibsqlSettings, SqliteLogCopy, SqliteSynchronous, StorageSettings } from './settings.ts'

export interface Migration {
  /** Stable and unique within the plugin; applied migrations are recorded by id, so never rename one. */
  readonly id: string
  readonly run: Effect.Effect<void, SqlError, SqlClient.SqlClient>
  /** Set by `rewriteInBatches`: after `run`, the table's rows are rewritten a short transaction at a time. */
  readonly batches?: RowBatches | undefined
}

/** A rewrite of an existing table, one rowid range per transaction: `rewrite` touches only the rows in `(after, upTo]`. */
interface RowBatches {
  readonly table: string
  readonly size: number
  readonly rewrite: (rows: { readonly after: number; readonly upTo: number }) => Effect.Effect<void, SqlError, SqlClient.SqlClient>
  readonly readAhead?: RowBatches['rewrite'] | undefined
}

/**
 * A migration that rewrites the rows of an existing table (a backfill, a side table filled from it) without holding the
 * write lock for the whole table: `prepare` (schema only: a new column, a new table) commits first, then each range of
 * `batchSize` rowids commits on its own, with a pause as long as the batch took so another process gets its writes in.
 * The cursor is saved with each batch, so a start that crashed resumes after the last committed range.
 *
 * A serve that predates the migration may still write rows the old way while it drains: readers treat the new shape as
 * optional instead of trusting the backfill to have reached every row.
 */
export const rewriteInBatches = (options: {
  readonly id: string
  readonly table: string
  readonly prepare?: Effect.Effect<void, SqlError, SqlClient.SqlClient> | undefined
  readonly rewrite: RowBatches['rewrite']
  /** Reads a range's rows before its transaction, so a slow disk is waited for while other processes can still write. */
  readonly readAhead?: RowBatches['rewrite'] | undefined
  readonly batchSize?: number | undefined
}): Migration => ({
  id: options.id,
  run: options.prepare ?? Effect.void,
  batches: { table: options.table, size: options.batchSize ?? 500, rewrite: options.rewrite, readAhead: options.readAhead },
})

/** A migration a process left alone because a running server owns the database's shape. */
export interface HeldStep {
  readonly plugin: string
  readonly id: string
}

/**
 * Set by a process that shares the database with a running server and is not taking its place (a `notre` command): a new
 * step of a plugin that already has steps here is written into this list and not run, because that server was started on
 * the older shape and a renamed column or a dropped table breaks it. Whoever sets it reads the list and stops. A list of
 * migrations with no step recorded still runs when it touches only the tables it makes itself, which the server has never
 * used; one statement that names anything already here holds the whole list.
 */
export const HeldSteps = Context.Reference<Array<HeldStep> | undefined>('notrecode/storage/HeldSteps', { defaultValue: () => undefined })

/** What ends a plugin's setup when its steps were held: a defect, for `migrate`'s callers cannot go on without their tables. */
export class MigrationsHeld extends Schema.TaggedError<MigrationsHeld>()('MigrationsHeld', {
  plugin: Schema.String,
  steps: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

/** Runs `effect` in one SQLite transaction; a failure or defect rolls everything back. */
export const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql.withTransaction(effect))

/**
 * The clients whose `_migrations` ledger this process already created, so a boot pays that one statement once and not
 * once per plugin. Keyed by the client object: a reopened database is a new client, and creates the ledger again.
 */
const ledgerReady = new WeakSet<SqlClient.SqlClient>()

/** One `migrate` call that had something to apply. */
export interface Migrated {
  readonly plugin: string
  readonly migrations: ReadonlyArray<Migration>
}

/** What the migrations of one client did: the calls in order, and how many rows each step changed (`plugin id rows`). */
export interface Recording {
  readonly calls: Array<Migrated>
  readonly changes: Array<string>
}

const recordings = new WeakMap<SqlClient.SqlClient, Recording>()

/** From now on, what `migrate` applies on this client is added to the answered recording. */
export const recordMigrations = (sql: SqlClient.SqlClient): Recording => {
  const recording: Recording = { calls: [], changes: [] }
  recordings.set(sql, recording)

  return recording
}

/** The migrations that made the copy a client's database started from (`database-template.ts`). */
const copies = new WeakMap<SqlClient.SqlClient, ReadonlyArray<Migrated>>()

export const startedFromCopy = (sql: SqlClient.SqlClient, calls: ReadonlyArray<Migrated>) => {
  copies.set(sql, calls)
}

const sameStep = (a: Migration, b: Migration) => a.id === b.id && a.run === b.run && a.batches === b.batches

/** Whether every step of `made` is in `now`, the same step in the same order; `now` may hold newer ones. */
const stillHolds = (made: ReadonlyArray<Migration>, now: ReadonlyArray<Migration>) => {
  let next = 0
  for (const step of now) {
    const expected = made[next]
    if (expected !== undefined && sameStep(expected, step)) next += 1
  }

  return next === made.length
}

/**
 * A database copied from other migrations than the ones this plugin has now would test the old schema: refuse it. A plugin
 * may migrate in separate lists, each on first use: a list the copy holds no step of was not run by the recorded boot, and
 * applies on top. So a list whose ids were all renamed since the copy was made is not refused.
 */
const refuseStaleCopy = (sql: SqlClient.SqlClient, options: Migrated) => {
  const ids = new Set(options.migrations.map(step => step.id))
  const made = copies.get(sql)?.filter(call => call.plugin === options.plugin && call.migrations.some(step => ids.has(step.id))) ?? []
  if (made.length === 0 || made.some(call => stillHolds(call.migrations, options.migrations))) return Effect.void

  return Effect.die(
    new Error(
      `The migrated copy this test home started from was made by other migrations of ${options.plugin}. Declare them once at module level, or add the test file to \`migratesItself\` in tooling/vitest/database-template.ts.`,
    ),
  )
}

/** The migration, adding to `recording` how many rows each of its writes changed. */
const counted = (recording: Recording, plugin: string, migration: Migration): Migration => {
  const count = (effect: Migration['run']) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const total = Effect.map(sql<{ readonly total: number }>`SELECT total_changes() AS total`, rows => rows[0]?.total ?? 0)
      const before = yield* total
      yield* effect
      recording.changes.push(`${plugin} ${migration.id} ${(yield* total) - before}`)
    })
  const { batches } = migration

  return {
    ...migration,
    run: count(migration.run),
    ...(batches === undefined ? {} : { batches: { ...batches, rewrite: rows => count(batches.rewrite(rows)) } }),
  }
}

/** A migration write that holds the lock past this is logged: every other writer on the file waited for it. */
const lockBudgetMillis = 100

/**
 * Runs one write transaction; its span carries the time it held the write lock, and a hold past the budget is logged at
 * INFO: the server's log keeps it, while a CLI command, which prints from WARN up, stays quiet (golden rule 11).
 */
const locked = Effect.fn('storage migration write')(function* <A, E, R>(
  where: { readonly plugin: string; readonly migration: string },
  effect: Effect.Effect<A, E, R>,
) {
  const started = yield* Clock.currentTimeMillis
  const result = yield* transaction(effect)
  const heldMs = (yield* Clock.currentTimeMillis) - started
  yield* Effect.annotateCurrentSpan({ plugin: where.plugin, migration: where.migration, heldMs })
  if (heldMs > lockBudgetMillis)
    yield* Effect.logInfo('storage migration held the write lock').pipe(Effect.annotateLogs({ plugin: where.plugin, migration: where.migration, heldMs }))

  return { result, heldMs }
})

/** Another process may have applied it since the ledger was read: the transaction re-reads the ledger for this one id. */
const applyOnce = Effect.fn('storage migration apply')(function* (options: { readonly plugin: string; readonly migration: Migration }) {
  const sql = yield* SqlClient.SqlClient
  const done = yield* sql`SELECT 1 FROM _migrations WHERE plugin = ${options.plugin} AND id = ${options.migration.id}`
  if (done.length > 0) return false
  yield* options.migration.run
  yield* sql`INSERT INTO _migrations (plugin, id, applied_at) VALUES (${options.plugin}, ${options.migration.id}, ${yield* Clock.currentTimeMillis})`

  return true
})

const Cursor = Schema.Array(Schema.Struct({ last_rowid: Schema.Number }))
const End = Schema.Array(Schema.Struct({ end: Schema.NullOr(Schema.Number) }))

/**
 * `prepare` and the cursor commit together, so a resumed start skips both; then one rowid range per transaction until
 * the cursor passes the table's last rowid (read again each batch: rows written meanwhile are rewritten too), and the
 * ledger records the migration and drops its cursor in the last one.
 */
const applyInBatches = Effect.fn('storage migrate batches')(function* (options: {
  readonly plugin: string
  readonly migration: Migration
  readonly batches: RowBatches
}) {
  const sql = yield* SqlClient.SqlClient
  const where = { plugin: options.plugin, migration: options.migration.id }
  yield* sql`CREATE TABLE IF NOT EXISTS _migration_cursors (plugin TEXT NOT NULL, id TEXT NOT NULL, last_rowid INTEGER NOT NULL, PRIMARY KEY (plugin, id))`
  // The cursor table is this module's own: a row it cannot read is a bug, not a failure a caller handles.
  const savedCursor = Effect.suspend(
    () => sql`SELECT last_rowid FROM _migration_cursors WHERE plugin = ${options.plugin} AND id = ${options.migration.id}`,
  ).pipe(
    Effect.flatMap(rows => Effect.orDie(Schema.decodeUnknownEffect(Cursor)(rows))),
    Effect.map(rows => rows[0]?.last_rowid),
  )
  const started = yield* locked(
    where,
    Effect.gen(function* () {
      const done = yield* sql`SELECT 1 FROM _migrations WHERE plugin = ${options.plugin} AND id = ${options.migration.id}`
      if (done.length > 0) return false
      if ((yield* savedCursor) !== undefined) return true
      yield* options.migration.run
      yield* sql`INSERT INTO _migration_cursors (plugin, id, last_rowid) VALUES (${options.plugin}, ${options.migration.id}, 0)`

      return true
    }),
  )
  if (!started.result) return false
  const { readAhead } = options.batches
  // Each range commits before the next one starts, and the pause between them is the point.
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one transaction at a time
  while (true) {
    if (readAhead !== undefined) {
      const saved = yield* savedCursor
      if (saved !== undefined) yield* readAhead({ after: saved, upTo: saved + options.batches.size })
    }
    const batch = yield* locked(
      where,
      Effect.gen(function* () {
        // Another process may be filling the same table: each batch goes on from what is saved, never from its own memory.
        const cursor = yield* savedCursor
        if (cursor === undefined) return 'finished elsewhere'
        const ends = yield* Schema.decodeUnknownEffect(End)(yield* sql`SELECT max(rowid) AS end FROM ${sql(options.batches.table)}`).pipe(Effect.orDie)
        const end = ends[0]?.end ?? 0
        if (cursor >= end) {
          yield* sql`INSERT INTO _migrations (plugin, id, applied_at) VALUES (${options.plugin}, ${options.migration.id}, ${yield* Clock.currentTimeMillis})`
          yield* sql`DELETE FROM _migration_cursors WHERE plugin = ${options.plugin} AND id = ${options.migration.id}`

          return 'finished'
        }
        const upTo = Math.min(end, cursor + options.batches.size)
        yield* options.batches.rewrite({ after: cursor, upTo })
        yield* sql`UPDATE _migration_cursors SET last_rowid = ${upTo} WHERE plugin = ${options.plugin} AND id = ${options.migration.id}`

        return 'more'
      }),
    )
    if (batch.result !== 'more') return batch.result === 'finished'
    yield* Effect.sleep(Duration.millis(Math.max(1, batch.heldMs)))
  }
})

/** Writes the steps into the process's list and ends the plugin's setup. */
const hold = (held: Array<HeldStep>, plugin: string, waiting: ReadonlyArray<Migration>) =>
  Effect.suspend(() => {
    held.push(...waiting.map(({ id }) => ({ plugin, id })))

    return Effect.die(
      new MigrationsHeld({
        plugin,
        steps: waiting.map(step => step.id),
        hint: 'Run `notre serve --restart`: the server runs them when it starts.',
      }),
    )
  })

/** The name of the table a statement makes, when it can reach no other one: no copied rows, no reference, nothing after it. */
const plainNewTable = (text: string) =>
  /\b(?:select|references)\b|;/iu.test(text) ? undefined : /^\s*create\s+table\s+(?:if\s+not\s+exists\s+)?(\w+)\s*\(/iu.exec(text)?.[1]

/**
 * Runs the first steps of a plugin beside a running server: all of them in one transaction, which `refuse` ends before
 * the first statement that names a table, view, index or trigger that was there before. The name is looked for in the
 * whole text, also as a column or in quotes (`content='messages'` of a search index reads that table): a step held for
 * nothing waits for the server's restart, one let through can break the server. Only a plain new table is judged by its
 * own name: its columns read nothing, whatever they are called.
 */
const onOwnTables = <A, E, R>(steps: Effect.Effect<A, E, R>, refuse: Effect.Effect<never>) =>
  transaction(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const present = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master
        WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('_migrations', '_migration_cursors')`
      const names = present.map(({ name }) => new RegExp(`(?<![\\w$])${RegExp.escape(name)}(?![\\w$])`, 'iu'))

      return yield* Effect.provideService(steps, Statement.CurrentTransformer, statement => {
        const [text] = statement.compile()
        const named = plainNewTable(text) ?? text

        return names.some(name => name.test(named)) ? refuse : Effect.succeed(statement)
      })
    }),
  )

/**
 * Applies a plugin's pending migrations in order and records each in `_migrations`. Each plugin owns its migrations, so
 * plugins never coordinate schema changes with each other. Safe to call on every start: a call with nothing pending reads
 * the ledger and writes nothing, so a warm boot opens no transaction per plugin.
 *
 * Each migration commits in its own transaction: the write lock is held for one migration at a time, not for their sum,
 * so a serve still running beside a booting successor gets its writes in between. One that holds the lock past 100 ms is
 * logged: a long migration blocks every other writer on the file, and belongs in `rewriteInBatches` instead.
 */
export const migrate = (options: { readonly plugin: string; readonly migrations: ReadonlyArray<Migration> }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    if (!ledgerReady.has(sql)) {
      yield* sql`CREATE TABLE IF NOT EXISTS _migrations (plugin TEXT NOT NULL, id TEXT NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (plugin, id))`
      ledgerReady.add(sql)
    }
    const recorded = new Set((yield* sql<{ readonly id: string }>`SELECT id FROM _migrations WHERE plugin = ${options.plugin}`).map(row => row.id))
    yield* refuseStaleCopy(sql, options)
    // Everything is already applied, and a transaction could only re-read what this read saw: return without opening one.
    if (options.migrations.every(migration => recorded.has(migration.id))) return []
    const waiting = options.migrations.filter(migration => !recorded.has(migration.id))
    const held = yield* HeldSteps
    if (held !== undefined && waiting.length < options.migrations.length) return yield* hold(held, options.plugin, waiting)
    const recording = recordings.get(sql)
    // Migrations depend on the ones before them, so they run strictly in order.
    const steps = Effect.forEach(waiting, pending => {
      const migration = recording === undefined ? pending : counted(recording, options.plugin, pending)
      const ran =
        migration.batches === undefined
          ? Effect.map(locked({ plugin: options.plugin, migration: migration.id }, applyOnce({ plugin: options.plugin, migration })), ({ result }) => result)
          : applyInBatches({ plugin: options.plugin, migration, batches: migration.batches })

      return Effect.map(ran, done => (done ? [migration.id] : []))
    })
    const applied = (yield* held === undefined ? steps : onOwnTables(steps, hold(held, options.plugin, waiting))).flat()

    recording?.calls.push(options)

    return applied
  }).pipe(Effect.withSpan('storage migrate', { attributes: { plugin: options.plugin } }))

/** What a driver opens: one database file, or a Durable Object's storage, becomes the `SqlClient` plugins program against. */
export interface StorageOpenOptions {
  readonly filename: string
  readonly readonly?: boolean | undefined
  readonly synchronous?: SqliteSynchronous | undefined
  readonly libsql?: LibsqlSettings | undefined
  /** Resolves a `secret:ALIAS` a driver's options name; a driver that needs one fails to open without it. */
  readonly resolveSecret?: ((ref: string) => Effect.Effect<Redacted.Redacted<string>, unknown>) | undefined
  /** How long a statement keeps retrying while another connection holds the write lock before it fails with SQLITE_BUSY. */
  readonly busyWait?: Duration.Input | undefined
  /** The longest a commit waits in the log before it is copied into the database and forced to the disk (30 s). */
  readonly copyLogEvery?: Duration.Input | undefined
  /** Who copies the log into the database: the connection itself (default), or a thread of its own. */
  readonly logCopy?: SqliteLogCopy | undefined
  /** Set in a process that is not the server: whether one runs on this database now. With `logCopy: thread` that server alone copies. */
  readonly besideServer?: Effect.Effect<boolean> | undefined
}

/**
 * The implementation a profile plugs in: the SQL API plugins write against is Effect's `SqlClient`, so a driver only
 * decides how that client is opened (a file, an in-memory database, another engine behind the same dialect). A provider
 * registers one under a unique id and callers select it with `storage.driver`.
 */
export interface StorageDriver {
  /** The id `storage.driver` names (`sqlite`). Unique among the drivers a profile loads: `openStorage` refuses two. */
  readonly id: string
  readonly open: (options: StorageOpenOptions) => Layer.Layer<SqlClient.SqlClient, unknown>
}

/** The configured `storage.driver` is not among the drivers this profile loaded, so nothing was opened. */
export class StorageDriverUnknown extends Schema.TaggedError<StorageDriverUnknown>()('StorageDriverUnknown', {
  driver: Schema.String,
  known: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

/** More than one loaded driver advertises the configured id, so which one opened would depend on registration order. */
export class StorageDriverAmbiguous extends Schema.TaggedError<StorageDriverAmbiguous>()('StorageDriverAmbiguous', {
  driver: Schema.String,
  registrations: Schema.Int,
  hint: Schema.String,
}) {}

/**
 * The layer that opens the configured driver, resolved once: `storage.driver` (else `sqlite`) among the drivers the
 * profile loaded, opened with that driver's own options. Boot fails clearly instead of guessing: an id no driver claims
 * names the ones the profile has, and an id several drivers claim refuses rather than taking whichever registered first.
 */
export const openStorage = Effect.fn('storage open')(function* (options: {
  readonly drivers: ReadonlyArray<StorageDriver>
  readonly filename: string
  readonly settings?: StorageSettings | undefined
  readonly readonly?: boolean | undefined
  readonly besideServer?: StorageOpenOptions['besideServer']
  readonly resolveSecret?: StorageOpenOptions['resolveSecret']
}): Effect.fn.Return<Layer.Layer<SqlClient.SqlClient, unknown>, StorageDriverUnknown | StorageDriverAmbiguous> {
  const id = options.settings?.driver ?? 'sqlite'
  const claiming = options.drivers.filter(candidate => candidate.id === id)
  if (claiming.length > 1)
    return yield* new StorageDriverAmbiguous({
      driver: id,
      registrations: claiming.length,
      hint: `${claiming.length} loaded drivers advertise storage.driver '${id}', so the one that opened would depend on registration order. Keep one driver with id '${id}' and drop the other from runtimeProfile({ storageDrivers }), or give the other driver its own id.`,
    })
  const driver = claiming[0]
  if (driver === undefined)
    return yield* new StorageDriverUnknown({
      driver: id,
      known: options.drivers.map(candidate => candidate.id),
      hint: `Set storage.driver to one of the loaded drivers (${options.drivers.map(candidate => candidate.id).join(', ')}), or load the plugin that provides it.`,
    })

  return driver.open({
    filename: options.filename,
    readonly: options.readonly,
    synchronous: options.settings?.sqlite?.synchronous,
    logCopy: options.settings?.sqlite?.logCopy,
    besideServer: options.besideServer,
    libsql: options.settings?.libsql,
    resolveSecret: options.resolveSecret,
  })
})
