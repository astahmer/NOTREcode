import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Clock, Deferred, Effect, Fiber, FileSystem, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { runKind } from '../src/authoring.ts'
import { makeDatabaseVacuum, makeVacuumOperations } from '../src/database-vacuum.ts'
import { runsCompactDatabase, runsReclaimSpace, runsStart } from '../src/index.ts'
import { bootKernel, platform, scratch } from './fixtures.ts'

/** Pages a dropped table leaves on the free list: 6000 pages of 4 KiB, three steps of 2048. */
const ballastRows = 6000

/** Fills and drops a table through a second connection, leaving its pages on the database's free list. */
const freePages = (db: string) =>
  Effect.flatMap(SqlClient.SqlClient, sql =>
    Effect.gen(function* () {
      yield* sql.unsafe('CREATE TABLE ballast (b BLOB)')
      yield* sql.unsafe(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ballastRows}) INSERT INTO ballast SELECT randomblob(3000) FROM n`,
      )
      yield* sql.unsafe('DROP TABLE ballast')
    }),
  ).pipe(Effect.provide(SqlitePlatform.node({ filename: db })), Effect.scoped)

/** A clock that moves a second forward on every read: a step loop reads it once per step. */
const steppingClock = Effect.map(Clock.Clock, (base): Clock.Clock => {
  let ticks = 0
  const now = () => {
    ticks += 1
    return base.currentTimeMillisUnsafe() + ticks * 1000
  }
  return {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    sleep: duration => base.sleep(duration),
  }
})

const Output = Schema.Struct({ ok: Schema.Boolean })

/** A run that stays `running` until the test releases it. */
const heldKind = (held: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'fixture-vacuum-held',
    version: '1.0.0',
    setup: Effect.succeed(
      runKind({
        kind: 'fixture.vacuum-held',
        description: 'Runs until released.',
        input: Schema.Struct({}),
        output: Output,
        startOperation: null,
        run: () => Effect.as(Effect.andThen(Deferred.succeed(held.reached, undefined), Deferred.await(held.release)), { ok: true }),
      }),
    ),
  })

const recentBackup = defineOperation({
  id: 'installation.recentBackup',
  kind: 'mutation',
  description: 'Answers a backup taken now.',
  input: Schema.Struct({ maxAgeHours: Schema.Number }),
  output: Schema.Struct({ archive: Schema.String, createdAt: Schema.Int, taken: Schema.Boolean }),
})

const backupFixture = definePlugin({
  id: 'fixture-recent-backup',
  version: '1.0.0',
  operations: [recentBackup],
  setup: Effect.succeed([contribute(recentBackup).impl({ name: 'taken', run: () => Effect.succeed({ archive: 'backup.tar.gz', createdAt: 0, taken: true }) })]),
})

describe('runs.reclaimSpace', () => {
  it.effect('skips before the one-time switch and never rewrites the file on its own', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const kernel = yield* bootKernel({ db: dirs.db })
      yield* freePages(dirs.db)

      const reclaimed = yield* kernel.invoke(runsReclaimSpace, {})
      assert.deepStrictEqual(reclaimed, { skipped: 'switchPending', steps: 0, pagesFreed: 0, freePagesLeft: 0, stoppedBy: null })
      const preview = yield* kernel.invoke(runsCompactDatabase, {})
      assert.deepInclude(preview, { incremental: false, compacted: false })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('after the switch, steps stop at the deadline, and a second call frees the rest', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const kernel = yield* bootKernel({ db: dirs.db })
      const compacted = yield* kernel.invoke(runsCompactDatabase, { confirm: true })
      assert.deepInclude(compacted, { incremental: true, compacted: true })
      yield* freePages(dirs.db)

      const clock = yield* steppingClock
      // About 36 steps of 128 pages free it all; the invocation itself reads the clock too, so only a range is fixed.
      const cut = yield* kernel.invoke(runsReclaimSpace, { budgetMillis: 20_500, pagesPerStep: 128 }).pipe(Effect.provideService(Clock.Clock, clock))
      assert.strictEqual(cut.stoppedBy, 'deadline')
      assert.isAtLeast(cut.steps, 1)
      assert.isAtMost(cut.steps, 20)
      assert.isAbove(cut.freePagesLeft, 0)
      assert.isAbove(cut.pagesFreed, 0)

      const rest = yield* kernel.invoke(runsReclaimSpace, {})
      assert.deepInclude(rest, { skipped: null, stoppedBy: 'empty', freePagesLeft: 0, pagesFreed: cut.freePagesLeft })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('skips while a run is running and frees the pages once it settles', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const kernel = yield* bootKernel({ db: dirs.db, plugins: [heldKind({ reached, release })] })
      yield* kernel.invoke(runsCompactDatabase, { confirm: true })
      yield* freePages(dirs.db)
      const run = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: 'fixture.vacuum-held', input: {}, runId: 'held' }))
      yield* Deferred.await(reached)

      const reclaimed = yield* kernel.invoke(runsReclaimSpace, {})
      assert.deepStrictEqual(reclaimed, { skipped: 'runActive', steps: 0, pagesFreed: 0, freePagesLeft: 0, stoppedBy: null })

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(run)
      assert.deepInclude(yield* kernel.invoke(runsReclaimSpace, {}), { skipped: null, stoppedBy: 'empty', freePagesLeft: 0 })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

describe('runs.compactDatabase', () => {
  it.live('counts what is still in the write-ahead log in the size it reports', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const kernel = yield* bootKernel({ db: dirs.db })
      yield* freePages(dirs.db)
      const sizeOf = (file: string) => Effect.map(fs.stat(file), info => Number(info.size))
      const log = yield* sizeOf(`${dirs.db}-wal`)
      assert.isAbove(log, 0)
      const preview = yield* kernel.invoke(runsCompactDatabase, {})
      assert.strictEqual(preview.bytesBefore, (yield* sizeOf(dirs.db)) + log)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('refuses the rewrite while a run is running and leaves the file as it was', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const kernel = yield* bootKernel({ db: dirs.db, plugins: [heldKind({ reached, release })] })
      const run = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: 'fixture.vacuum-held', input: {}, runId: 'held' }))
      yield* Deferred.await(reached)

      const refused = yield* Effect.flip(kernel.invoke(runsCompactDatabase, { confirm: true }))
      assert.include(String(refused.message), 'run held is running')
      assert.deepInclude(yield* kernel.invoke(runsCompactDatabase, {}), { incremental: false })

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(run)
      assert.deepInclude(yield* kernel.invoke(runsCompactDatabase, { confirm: true }), { incremental: true, compacted: true })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('leaves the write-ahead log empty, so the rewrite gives its space back at once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* freePages(dirs.db)
      const kernel = yield* bootKernel({ db: dirs.db })
      assert.deepInclude(yield* kernel.invoke(runsCompactDatabase, { confirm: true }), { compacted: true })
      const fs = yield* FileSystem.FileSystem
      assert.strictEqual(Number((yield* fs.stat(`${dirs.db}-wal`)).size), 0)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('refuses when the backup it takes first leaves too little room, and says how much is missing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const kernel = yield* bootKernel({ db: dirs.db, plugins: [backupFixture] })
      yield* freePages(dirs.db)
      const refused = yield* Effect.gen(function* () {
        const real = Option.getOrThrow(yield* makeDatabaseVacuum())
        const bytes = yield* real.databaseBytes
        // Read for the report, before the backup, and after it.
        const room = [2 * bytes, 2 * bytes, 2 * bytes - 3 * 1024 * 1024]
        const vacuum = { ...real, freeDiskBytes: Effect.sync(() => room.shift() ?? 0) }
        const operations = yield* makeVacuumOperations({ vacuum: Option.some(vacuum), requireBackup: true })

        return yield* Effect.flip(operations.compact({ confirm: true }))
      }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(SqlitePlatform.node({ filename: dirs.db })), Effect.scoped)
      assert.include(refused.message, `so ${3 * 1024 * 1024} are missing`)
      assert.include(refused.hint, 'Free at least 3 MiB')
      assert.deepInclude(yield* kernel.invoke(runsCompactDatabase, {}), { incremental: false, compacted: false })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('refuses before it takes a backup when the disk has no room for the second copy, and names the room it needs', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const backups: Array<true> = []
      const counting = definePlugin({
        id: 'fixture-counted-backup',
        version: '1.0.0',
        operations: [recentBackup],
        setup: Effect.succeed([
          contribute(recentBackup).impl({
            name: 'counted',
            run: () =>
              Effect.sync(() => {
                backups.push(true)

                return { archive: 'backup.tar.gz', createdAt: 0, taken: true }
              }),
          }),
        ]),
      })
      const kernel = yield* bootKernel({ db: dirs.db, plugins: [counting] })
      yield* freePages(dirs.db)
      yield* Effect.gen(function* () {
        const real = Option.getOrThrow(yield* makeDatabaseVacuum())
        const bytes = yield* real.databaseBytes
        const vacuum = { ...real, freeDiskBytes: Effect.succeed(bytes) }
        const operations = yield* makeVacuumOperations({ vacuum: Option.some(vacuum), requireBackup: true })
        const refused = yield* Effect.flip(operations.compact({ confirm: true }))
        assert.include(refused.message, `only ${bytes} bytes are free beside the ${bytes}-byte database; the rewrite needs ${2 * bytes}`)
        assert.include(refused.hint, `Free at least ${Math.ceil(bytes / 1024 ** 2)} MiB`)
        assert.isEmpty(backups)
        assert.strictEqual(yield* real.databaseBytes, bytes, 'the file is untouched')
      }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(SqlitePlatform.node({ filename: dirs.db })), Effect.scoped)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
