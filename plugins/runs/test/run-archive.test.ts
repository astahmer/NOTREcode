import { assert, describe, it } from '@effect/vitest'
import { backupPlugin } from '@notrecode/backup'
import { readColdSegment } from '@notrecode/storage/cold-segments'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { runsArchiveSteps, runsFork, runsGet, runsList, runsPrune, runsReject, runsReplay, runsRetry, runsStart } from '../src/index.ts'
import { coldStep } from '../src/run-archive.ts'
import { runsOptionsOf } from '../src/settings.ts'
import { approvalPlugin, platform, restart } from './fixtures.ts'

const Segment = Schema.Struct({ file: Schema.String, rows: Schema.Number, sha256: Schema.String })
const Daily = Schema.Struct({ kind: Schema.String, state: Schema.String, runs: Schema.Number })
const ArchivedRow = Schema.Struct({ table: Schema.String, row: Schema.Struct({ run_id: Schema.String }) })

/** A home laid out like an installation's: the database under `data/`, gate backups beside it under `backups/gate/`. */
const home = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-run-archive-' })
  const data = path.join(root, 'data')
  yield* fs.makeDirectory(data)
  const backups = Effect.map(fs.readDirectory(path.join(root, 'backups', 'gate')).pipe(Effect.orElseSucceed(() => [])), names =>
    names.filter(name => name.endsWith('.tar.gz')),
  )

  return {
    root,
    db: path.join(data, 'notrecode.sqlite'),
    file: path.join(root, 'out.txt'),
    archive: path.join(data, 'archive', 'runs'),
    backups,
    backup: backupPlugin({ home: root, dataDir: data, sqlite: path.join(data, 'notrecode.sqlite'), expose: false }),
  }
})

/** The journal tables as another process reads them once the kernel closed its connection. */
const query = <S extends Schema.Top>(db: string, schema: S, statement: string) =>
  Effect.flatMap(SqlClient.SqlClient, sql => Effect.flatMap(sql.unsafe(statement), Schema.decodeUnknownEffect(Schema.Array(schema)))).pipe(
    Effect.provide(SqlitePlatform.node({ filename: db })),
  )

const quiet = { storageWarning: false, timerPollInterval: '1 day' } as const

describe('runs.prune archive', () => {
  it.effect('writes every pruned run to a verified segment and counts it in runs_daily before deleting it', () =>
    Effect.gen(function* () {
      const scratch = yield* home
      yield* restart({
        db: scratch.db,
        runs: quiet,
        use: session =>
          Effect.gen(function* () {
            const start = (runId: string, lines: ReadonlyArray<string>) =>
              session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: scratch.file, lines }, runId })
            yield* start('old-a', ['a'])
            yield* start('old-b', ['b'])
            yield* TestClock.adjust('31 days')
            yield* start('new', ['c'])
            const pruned = yield* session.kernel.invoke(runsPrune, { olderThanDays: 30, confirm: true })
            assert.sameMembers([...pruned.pruned], ['old-a', 'old-b'])
            assert.deepStrictEqual(
              (yield* session.kernel.invoke(runsList, {})).map(run => run.runId),
              ['new'],
            )
          }),
      })
      const path = yield* Path.Path
      const [segment, ...others] = yield* query(scratch.db, Segment, 'SELECT file, rows, sha256 FROM run_archive_segments')
      assert.isDefined(segment)
      assert.lengthOf(others, 0)
      const lines = yield* readColdSegment({ ...segment, file: path.join(scratch.archive, segment.file) })
      const rows = lines.map(line => Schema.decodeUnknownSync(Schema.fromJsonString(ArchivedRow))(line))
      assert.sameMembers(
        rows.filter(row => row.table === 'runs').map(row => row.row.run_id),
        ['old-a', 'old-b'],
      )
      assert.isAbove(rows.filter(row => row.table === 'run_events').length, 0)
      assert.deepStrictEqual(yield* query(scratch.db, Daily, 'SELECT kind, state, runs FROM runs_daily'), [
        { kind: 'fixture.lines', state: 'completed', runs: 2 },
      ])
    }).pipe(Effect.provide(platform)),
  )

  it.effect(
    'deletes only behind a verified backup younger than a day, taking one when none is',
    () =>
      Effect.gen(function* () {
        const scratch = yield* home
        const gated = { ...quiet, requireBackup: true }
        yield* restart({
          db: scratch.db,
          runs: gated,
          use: session =>
            Effect.gen(function* () {
              yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: scratch.file, lines: ['a'] }, runId: 'old-a' })
              yield* TestClock.adjust('31 days')
              const refused = yield* Effect.flip(session.kernel.invoke(runsPrune, { olderThanDays: 30, confirm: true }))
              assert.include(refused.message, 'no verified backup younger than 24 h')
              assert.lengthOf(yield* session.kernel.invoke(runsList, {}), 1)
            }),
        })
        assert.lengthOf(yield* query(scratch.db, Segment, 'SELECT file, rows, sha256 FROM run_archive_segments'), 0)
        yield* restart({
          db: scratch.db,
          runs: gated,
          plugins: [scratch.backup],
          use: session =>
            Effect.gen(function* () {
              const pruned = yield* session.kernel.invoke(runsPrune, { olderThanDays: 30, confirm: true })
              assert.deepStrictEqual(pruned.pruned, ['old-a'])
            }),
        })
        assert.lengthOf(yield* scratch.backups, 1)
      }).pipe(Effect.provide(platform)),
    // A real backup: a VACUUM INTO, a tar.gz written and read back twice.
    30_000,
  )
})

describe('runs settings retention', () => {
  it('an installation prunes past 30 days behind a backup unless retention says enabled: false', () => {
    assert.deepInclude(runsOptionsOf({}), { retention: { olderThanDays: 30, keepLatest: 100, archiveStepsAfterDays: 7 }, requireBackup: true })
    assert.deepInclude(runsOptionsOf({ retention: { olderThanDays: 7 } }), { retention: { olderThanDays: 7, keepLatest: 100, archiveStepsAfterDays: 7 } })
    assert.notProperty(runsOptionsOf({ retention: { enabled: false } }), 'retention')
  })
})

const Step = Schema.Struct({ name: Schema.String, result: Schema.String })

describe('runs.archiveSteps', () => {
  it.effect('moves a settled run’s step results to a segment, and a replay or fork restores them with the same outcome', () =>
    Effect.gen(function* () {
      const scratch = yield* home
      const steps = (runId: string) => query(scratch.db, Step, `SELECT name, result FROM run_activities WHERE run_id = '${runId}' ORDER BY name`)
      const before = yield* restart({
        db: scratch.db,
        runs: quiet,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: scratch.file, lines: ['a', 'b'] }, runId: 'old-a' })
            yield* TestClock.adjust('8 days')
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: scratch.file, lines: ['c'] }, runId: 'new' })

            return yield* session.kernel.invoke(runsReplay, { runId: 'old-a' })
          }),
      })
      const hot = yield* steps('old-a')
      assert.isAbove(hot.length, 1)
      const moved = yield* restart({
        db: scratch.db,
        runs: quiet,
        use: session =>
          Effect.gen(function* () {
            const counted = yield* session.kernel.invoke(runsArchiveSteps, { kind: 'fixture.lines' })
            assert.deepStrictEqual(counted, {
              runs: 1,
              steps: hot.length,
              bytes: hot.reduce((sum, step) => sum + step.result.length, 0),
              segmentBytes: 0,
            })
            assert.deepStrictEqual(yield* steps('old-a'), hot, 'a dry run moves nothing')

            return yield* session.kernel.invoke(runsArchiveSteps, { kind: 'fixture.lines', apply: true })
          }),
      })
      assert.deepInclude(moved, { runs: 1, steps: hot.length })
      assert.isAbove(moved.segmentBytes, 0)
      assert.deepStrictEqual(
        (yield* steps('old-a')).map(step => step.result),
        hot.map(() => coldStep),
      )
      assert.deepStrictEqual((yield* steps('new')).length, 1, 'a run updated within the week keeps its results')
      const after = yield* restart({
        db: scratch.db,
        runs: quiet,
        use: session => session.kernel.invoke(runsReplay, { runId: 'old-a' }),
      })
      assert.deepStrictEqual(after, before)
      assert.deepStrictEqual(yield* steps('old-a'), hot, 'the replay restored every result')

      yield* restart({
        db: scratch.db,
        runs: quiet,
        use: session => session.kernel.invoke(runsArchiveSteps, { kind: 'fixture.lines', apply: true }),
      })
      const forked = yield* restart({
        db: scratch.db,
        runs: quiet,
        use: session => session.kernel.invoke(runsFork, { runId: 'old-a', through: 1 }),
      })
      assert.strictEqual(forked.run.state, 'completed')
      assert.deepStrictEqual(yield* steps('old-a'), hot, 'the fork restored every result first')
    }).pipe(Effect.provide(platform)),
  )

  it.effect('moves results only behind a verified backup younger than a day', () =>
    Effect.gen(function* () {
      const scratch = yield* home
      yield* restart({
        db: scratch.db,
        runs: { ...quiet, requireBackup: true },
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: scratch.file, lines: ['a'] }, runId: 'old-a' })
            yield* TestClock.adjust('8 days')
            const refused = yield* Effect.flip(session.kernel.invoke(runsArchiveSteps, { kind: 'fixture.lines', apply: true }))
            assert.include(refused.message, 'no verified backup younger than 24 h')
          }),
      })
      assert.notInclude(
        (yield* query(scratch.db, Step, `SELECT name, result FROM run_activities WHERE run_id = 'old-a'`)).map(step => step.result),
        coldStep,
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a retry of a failed run whose results moved replays them from the segment instead of reading the placeholder', () =>
    Effect.gen(function* () {
      const scratch = yield* home
      yield* restart({
        db: scratch.db,
        runs: quiet,
        plugins: [approvalPlugin({ failAfterRejection: 1 })],
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.approval-retry', input: {}, runId: 'run-1' })
            assert.deepInclude((yield* session.kernel.invoke(runsReject, { runId: 'run-1' })).run, { state: 'failed' })
            yield* TestClock.adjust('8 days')
            assert.deepInclude(yield* session.kernel.invoke(runsArchiveSteps, { kind: 'fixture.approval-retry', apply: true }), { runs: 1 })
            assert.strictEqual((yield* session.kernel.invoke(runsRetry, { runId: 'run-1' })).state, 'completed')
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'run-1' })).output, { decision: 'rejected', by: 'local' })
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})
