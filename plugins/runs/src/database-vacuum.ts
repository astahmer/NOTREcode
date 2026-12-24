import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { databaseSize } from '@notrecode/runtime-contracts/database-size'
import { ensureRecentBackup } from '@notrecode/runtime-contracts/recent-backup'
import { SqlClient } from 'effect/sql'
import { JournalError } from './contracts.ts'
import { type runsCompactDatabase, type runsReclaimSpace } from './storage-contracts.ts'

const decodeDatabaseFiles = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ file: Schema.String })))

const decodeAutoVacuum = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ auto_vacuum: Schema.Number })))

const decodeFreelist = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ freelist_count: Schema.Number })))

/** `PRAGMA auto_vacuum` reads 2 once a VACUUM has applied `INCREMENTAL`. */
const incrementalMode = 2

export interface Reclaimed {
  readonly steps: number
  readonly pagesFreed: number
  readonly freePagesLeft: number
  readonly stoppedBy: 'empty' | 'deadline'
}

export interface DatabaseVacuum {
  readonly incremental: Effect.Effect<boolean, Error>
  readonly databaseBytes: Effect.Effect<number, Error>
  readonly freeDiskBytes: Effect.Effect<number, Error>
  /** One full VACUUM that applies `auto_vacuum = INCREMENTAL`: it holds the database for its whole length. */
  readonly switchToIncremental: Effect.Effect<void, Error>
  /** Frees `pagesPerStep` pages at a time until none are left or `budgetMillis` has passed, then truncates the WAL. */
  readonly reclaim: (options: { readonly budgetMillis: number; readonly pagesPerStep: number }) => Effect.Effect<Reclaimed, Error>
}

/**
 * The database file's own upkeep: switching it to incremental vacuum once, then giving freed pages back to the disk in
 * short steps. `None` for an in-memory database or a host without a file system.
 */
export const makeDatabaseVacuum = Effect.fn('database vacuum make')(function* () {
  const sql = yield* SqlClient.SqlClient
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)
  if (Option.isNone(fs) || Option.isNone(path)) return Option.none<DatabaseVacuum>()
  const [main] = yield* sql`SELECT file FROM pragma_database_list WHERE name = 'main'`.pipe(Effect.flatMap(decodeDatabaseFiles))
  if (main === undefined || main.file === '') return Option.none<DatabaseVacuum>()
  const file = main.file

  const freePages = Effect.map(Effect.flatMap(sql.unsafe('PRAGMA freelist_count'), decodeFreelist), ([row]) => row?.freelist_count ?? 0)

  const reclaim = (options: { readonly budgetMillis: number; readonly pagesPerStep: number }) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + options.budgetMillis
      const before = yield* freePages
      const step = (steps: number, left: number): Effect.Effect<Reclaimed, Error> =>
        Effect.gen(function* () {
          if (left === 0) return { steps, pagesFreed: before, freePagesLeft: 0, stoppedBy: 'empty' as const }
          if ((yield* Clock.currentTimeMillis) >= deadline) return { steps, pagesFreed: before - left, freePagesLeft: left, stoppedBy: 'deadline' as const }
          yield* sql.unsafe(`PRAGMA incremental_vacuum(${options.pagesPerStep})`)
          // Each step is its own write: a writer waiting on the lock goes between two steps.
          yield* Effect.yieldNow
          const next = yield* freePages

          return yield* step(steps + 1, next)
        })
      const reclaimed = yield* step(0, before)
      yield* sql.unsafe('PRAGMA wal_checkpoint(TRUNCATE)')

      return reclaimed
    }).pipe(Effect.withSpan('database vacuum reclaim'))

  const vacuum: DatabaseVacuum = {
    incremental: Effect.map(Effect.flatMap(sql.unsafe('PRAGMA auto_vacuum'), decodeAutoVacuum), ([row]) => row?.auto_vacuum === incrementalMode),
    databaseBytes: databaseSize(file).pipe(Effect.provideService(FileSystem.FileSystem, fs.value)),
    freeDiskBytes: Effect.tryPromise({
      try: async () => {
        const { statfs } = await import('node:fs/promises')
        const info = await statfs(path.value.dirname(file))
        return info.bavail * info.bsize
      },
      catch: error =>
        new JournalError({
          operation: 'freeDiskBytes',
          message: `could not read the free space beside ${file}: ${String(error)}`,
          hint: 'Check that the database directory is readable, then retry.',
        }),
    }),
    // The rewrite lands in the WAL first: without a checkpoint the file doubles until the next one.
    switchToIncremental: sql
      .unsafe('PRAGMA auto_vacuum = INCREMENTAL')
      .pipe(
        Effect.andThen(sql.unsafe('VACUUM')),
        Effect.andThen(sql.unsafe('PRAGMA wal_checkpoint(TRUNCATE)')),
        Effect.asVoid,
        Effect.withSpan('database vacuum switch'),
      ),
    reclaim,
  }

  return Option.some(vacuum)
})

const decodeActive = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String })))

const defaultBudgetMillis = 30_000

/** 2048 pages of 4 KiB: about 8 MB per step, measured at 2–22 ms on a 1.5 GB database. */
const defaultPagesPerStep = 2048

/** The full rewrite writes a second copy of the file before it drops the first. */
const roomFactor = 2

const mebibyte = 1024 * 1024

/** A refusal keeps its own next step; anything else is the database or its disk failing. */
const failed = (operation: string) => (cause: Error) =>
  cause instanceof JournalError
    ? cause
    : new JournalError({ operation, message: cause.message, hint: 'Check that the database file and its directory are writable, then retry.' })

/** `runs.compactDatabase` and `runs.reclaimSpace` over the database this plugin's journal lives in. */
export const makeVacuumOperations = Effect.fn('runs vacuum operations make')(function* (options: {
  readonly vacuum: Option.Option<DatabaseVacuum>
  readonly requireBackup: boolean
}) {
  const sql = yield* SqlClient.SqlClient
  const active = Effect.map(Effect.flatMap(sql`SELECT run_id FROM runs WHERE state IN ('queued', 'running') LIMIT 1`, decodeActive), ([row]) =>
    Option.fromUndefinedOr(row?.run_id),
  )

  /** Refuses the rewrite while a run is live or the disk has no room for the second copy. */
  const ready = (vacuum: DatabaseVacuum) =>
    Effect.gen(function* () {
      const running = yield* active
      if (Option.isSome(running))
        return yield* new JournalError({
          operation: 'compactDatabase',
          message: `run ${running.value} is running, and the rewrite would hold the database for its whole length`,
          hint: 'Retry once runs.list shows no queued or running run.',
        })
      const free = yield* vacuum.freeDiskBytes
      const bytes = yield* vacuum.databaseBytes
      const missing = roomFactor * bytes - free
      if (missing > 0)
        return yield* new JournalError({
          operation: 'compactDatabase',
          message: `only ${free} bytes are free beside the ${bytes}-byte database; the rewrite needs ${roomFactor * bytes}, so ${missing} are missing`,
          hint: `Free at least ${Math.ceil(missing / mebibyte)} MiB on that disk, then retry.`,
        })
    })

  const compact = (input: typeof runsCompactDatabase.input.Type) =>
    Effect.gen(function* () {
      if (Option.isNone(options.vacuum)) return { incremental: false, compacted: false, bytesBefore: 0, bytesAfter: 0, freeDiskBytes: 0, millis: 0 }
      const vacuum = options.vacuum.value
      const incremental = yield* vacuum.incremental
      const bytesBefore = yield* vacuum.databaseBytes
      const freeDiskBytes = yield* vacuum.freeDiskBytes
      const unchanged = { incremental, compacted: false, bytesBefore, bytesAfter: bytesBefore, freeDiskBytes, millis: 0 }
      if (input.confirm !== true || incremental) return unchanged
      yield* ready(vacuum)
      if (options.requireBackup) {
        const backup = yield* ensureRecentBackup({ maxAgeHours: 24 }).pipe(
          Effect.mapError(refused => new JournalError({ operation: 'compactDatabase', message: refused.message, hint: refused.hint })),
        )
        yield* Effect.logInfo(`runs: compacting the database, backed up in ${backup.archive}${backup.taken ? ' (taken now)' : ''}`)
        // A backup taken now ran for minutes and left its archive on this disk.
        yield* ready(vacuum)
      }
      const started = yield* Clock.currentTimeMillis
      yield* vacuum.switchToIncremental
      const millis = (yield* Clock.currentTimeMillis) - started
      const bytesAfter = yield* vacuum.databaseBytes
      yield* Effect.logInfo(`runs: compacted the database from ${bytesBefore} to ${bytesAfter} bytes in ${millis} ms; it now frees pages in place`)

      return { incremental: yield* vacuum.incremental, compacted: true, bytesBefore, bytesAfter, freeDiskBytes, millis }
    }).pipe(Effect.mapError(failed('compactDatabase')), Effect.withSpan('runs compact database'))

  const reclaimSpace = (input: typeof runsReclaimSpace.input.Type) =>
    Effect.gen(function* () {
      const skipped = (reason: 'switchPending' | 'runActive' | 'inMemory') => ({
        skipped: reason,
        steps: 0,
        pagesFreed: 0,
        freePagesLeft: 0,
        stoppedBy: null,
      })
      if (Option.isNone(options.vacuum)) return skipped('inMemory')
      if (!(yield* options.vacuum.value.incremental)) return skipped('switchPending')
      if (Option.isSome(yield* active)) return skipped('runActive')
      const reclaimed = yield* options.vacuum.value.reclaim({
        budgetMillis: input.budgetMillis ?? defaultBudgetMillis,
        pagesPerStep: input.pagesPerStep ?? defaultPagesPerStep,
      })

      return { skipped: null, ...reclaimed }
    }).pipe(Effect.mapError(failed('reclaimSpace')), Effect.withSpan('runs reclaim space'))

  return { compact, reclaimSpace }
})
