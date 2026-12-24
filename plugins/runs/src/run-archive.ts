import { readColdSegment, writeColdSegment } from '@notrecode/storage/cold-segments'
import { transaction } from '@notrecode/storage'
import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { JournalError, RunStates } from './contracts.ts'
import type { Journal } from './journal.ts'

/** Every table that holds a run's journal, each keyed by `run_id`: what a prune deletes, so what it archives first. */
const journalTables = ['runs', 'run_activities', 'run_signals', 'run_latched_events', 'run_events', 'run_waits', 'run_records', 'run_cold_steps'] as const

const Cell = Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))

/** One journal row exactly as stored, with the table it came from, so a restore can write it back. */
const ArchivedRow = Schema.Struct({ table: Schema.Literals(journalTables), row: Schema.Record(Schema.String, Cell) })

const encodeLine = Schema.encodeEffect(Schema.fromJsonString(ArchivedRow))

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Record(Schema.String, Cell)))

const RunSummary = Schema.Struct({ run_id: Schema.String, kind: Schema.String, state: Schema.String, updated_at: Schema.Number })

const decodeSummaries = Schema.decodeUnknownEffect(Schema.Array(RunSummary))

const DatabaseFile = Schema.Struct({ file: Schema.String })

const decodeDatabaseFiles = Schema.decodeUnknownEffect(Schema.Array(DatabaseFile))

/** Run ids per `IN (...)`: well under SQLite's bound-parameter limit. */
const selectBatch = 500

/** Events one statement reads: from a cold disk each row can be a page of its own, and nothing else is answered meanwhile. */
const eventPage = 50

const dayOf = (millis: number) => new Date(millis).toISOString().slice(0, 10)

/** What one archive wrote: the segment beside the database, and the runs it holds, for the daily rollup once they are deleted. */
interface ArchivedRuns {
  readonly file: string
  readonly runs: ReadonlyArray<typeof RunSummary.Type>
}

/** What a step result reads as once it moved to a segment: no JSON text starts with `~`, so no real result is mistaken for it. */
export const coldStep = '~cold'

const ColdStep = Schema.Struct({ name: Schema.String, result: Schema.String })

const encodeStep = Schema.encodeEffect(Schema.fromJsonString(ColdStep))

const decodeStep = Schema.decodeUnknownEffect(Schema.fromJsonString(ColdStep))

const decodeSteps = Schema.decodeUnknownEffect(Schema.Array(ColdStep))

const decodeRunIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String })))

const StepTotals = Schema.Struct({ steps: Schema.Number, bytes: Schema.NullOr(Schema.Number) })

const decodeStepTotals = Schema.decodeUnknownEffect(Schema.NonEmptyArray(StepTotals))

const ColdSegmentRow = Schema.Struct({ file: Schema.String, rows: Schema.Number, sha256: Schema.String })

const decodeColdSegmentRows = Schema.decodeUnknownEffect(Schema.Array(ColdSegmentRow))

/** One run's step results moved to a segment. */
interface FrozenSteps {
  readonly steps: number
  readonly bytes: number
  readonly segmentBytes: number
}

export interface RunArchive {
  /** Writes and verifies one segment holding every journal row of `runIds`, and records it; `null` when they hold none. */
  readonly archive: (runIds: ReadonlyArray<string>) => Effect.Effect<ArchivedRuns | null, JournalError>
  /** Counts deleted runs into `runs_daily` by the day they settled, their kind and their final state. */
  readonly rollup: (runs: ReadonlyArray<typeof RunSummary.Type>) => Effect.Effect<void, JournalError>
  /** Settled runs of `kind` last updated before `before` that still hold a step result in the journal, at most `limit`. */
  readonly freezable: (options: {
    readonly kind: string
    readonly before: number
    readonly limit: number
  }) => Effect.Effect<ReadonlyArray<string>, JournalError>
  /** What moving `runIds`' step results would move. */
  readonly measureSteps: (runIds: ReadonlyArray<string>) => Effect.Effect<{ readonly steps: number; readonly bytes: number }, JournalError>
  /** Writes and verifies one segment of the run's step results, then swaps each result in the journal for `coldStep`. */
  readonly freezeSteps: (runId: string) => Effect.Effect<FrozenSteps | null, JournalError>
  /** `journal` with a run's step results restored from its segment the first time a read meets `coldStep`. */
  readonly thawing: (journal: Journal) => Journal
}

const failed = (operation: string) => (cause: { readonly message: string }) => new JournalError({ operation, message: cause.message })

const chunks = <A>(items: ReadonlyArray<A>, size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))

/**
 * The run journal's archive under `archive/runs` beside the database file, so a home moved or restored as a whole keeps
 * it. `None` for an in-memory database or a host without a file system: there is nowhere durable to write.
 */
export const makeRunArchive = Effect.fn('run archive make')(function* () {
  const sql = yield* SqlClient.SqlClient
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)
  if (Option.isNone(fs) || Option.isNone(path)) return Option.none<RunArchive>()
  const [main] = yield* sql`SELECT file FROM pragma_database_list WHERE name = 'main'`.pipe(Effect.flatMap(decodeDatabaseFiles))
  if (main === undefined || main.file === '') return Option.none<RunArchive>()
  const directory = path.value.join(path.value.dirname(main.file), 'archive', 'runs')

  const archive = (runIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const lines: Array<string> = []
      const runs: Array<typeof RunSummary.Type> = []
      const keep = (table: (typeof journalTables)[number], rows: ReadonlyArray<Record<string, string | number | null>>) =>
        Effect.gen(function* () {
          if (table === 'runs') runs.push(...(yield* decodeSummaries(rows)))
          lines.push(...(yield* Effect.forEach(rows, row => encodeLine({ table, row }))))
          // Between two reads the server answers whoever waits.
          yield* Effect.yieldNow
        })
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one run and table at a time keeps each read short
      for (const runId of runIds)
        for (const table of journalTables) {
          if (table !== 'run_events') {
            yield* keep(table, yield* decodeRows(yield* sql`SELECT * FROM ${sql.literal(table)} WHERE run_id = ${runId}`))
            continue
          }
          let after = 0
          while (true) {
            const rows = yield* decodeRows(yield* sql`SELECT * FROM run_events WHERE run_id = ${runId} AND seq > ${after} ORDER BY seq LIMIT ${eventPage}`)
            yield* keep(table, rows)
            if (rows.length < eventPage) break
            after = Number(rows.at(-1)?.['seq'])
          }
        }
      if (lines.length === 0) return null
      const day = dayOf(yield* Clock.currentTimeMillis)
      const segment = yield* writeColdSegment({ directory: path.value.join(directory, day.slice(0, 7)), name: `runs-${day}`, lines })
      const file = path.value.relative(directory, segment.file)
      yield* sql`INSERT INTO run_archive_segments (file, run_ids, rows, sha256, bytes, archived_at)
        VALUES (${file}, ${JSON.stringify(runIds)}, ${segment.rows}, ${segment.sha256}, ${segment.bytes}, ${yield* Clock.currentTimeMillis})
        ON CONFLICT (file) DO NOTHING`
      const archived: ArchivedRuns = { file, runs }

      return archived
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs.value),
      Effect.provideService(Path.Path, path.value),
      Effect.mapError(failed('archive')),
      Effect.withSpan('run archive', { attributes: { runs: runIds.length } }),
    )

  const rollup = (runs: ReadonlyArray<typeof RunSummary.Type>) =>
    transaction(
      Effect.forEach(
        runs,
        run => sql`INSERT INTO runs_daily (day, kind, state, runs) VALUES (${dayOf(run.updated_at)}, ${run.kind}, ${run.state}, 1)
          ON CONFLICT (day, kind, state) DO UPDATE SET runs = runs + 1`,
        { discard: true },
      ),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(failed('rollup')), Effect.withSpan('run archive rollup'))

  const stepsDirectory = path.value.join(path.value.dirname(main.file), 'archive', 'steps')

  /**
   * A run with a row in `run_cold_steps` has its results in a segment, so they are not read to see it: that read every
   * ended run older than a week with its steps, 3.5 s of each server start (2026-12-24). Kind and age come off the index
   * first, because `state` lies behind the run's input and snapshot; `CROSS JOIN` keeps SQLite from starting at every ended run.
   */
  const freezable = (options: { readonly kind: string; readonly before: number; readonly limit: number }) =>
    sql`WITH aged AS MATERIALIZED (SELECT run_id FROM runs INDEXED BY runs_thread_kind WHERE kind = ${options.kind} AND updated_at < ${options.before})
      SELECT runs.run_id FROM aged CROSS JOIN runs ON runs.run_id = aged.run_id WHERE aged.run_id NOT IN (SELECT run_id FROM run_cold_steps)
        AND state IN ${sql.in(RunStates.terminal)}
        AND (compensation IS NULL OR compensation NOT IN ('pending', 'running'))
        AND EXISTS (SELECT 1 FROM run_activities a WHERE a.run_id = runs.run_id AND a.result != ${coldStep})
      ORDER BY updated_at LIMIT ${options.limit}`.pipe(
      Effect.flatMap(decodeRunIds),
      Effect.map(rows => rows.map(row => row.run_id)),
      Effect.mapError(failed('freezable')),
    )

  const measureSteps = (runIds: ReadonlyArray<string>) =>
    Effect.map(
      Effect.forEach(chunks(runIds, selectBatch), ids =>
        Effect.flatMap(
          sql`SELECT COUNT(*) AS steps, SUM(LENGTH(result)) AS bytes FROM run_activities WHERE ${sql.in('run_id', ids)} AND result != ${coldStep}`,
          decodeStepTotals,
        ),
      ),
      totals => ({
        steps: totals.reduce((sum, [row]) => sum + row.steps, 0),
        bytes: totals.reduce((sum, [row]) => sum + (row.bytes ?? 0), 0),
      }),
    ).pipe(Effect.mapError(failed('measureSteps')))

  const freezeSteps = (runId: string) =>
    Effect.gen(function* () {
      const steps = yield* decodeSteps(yield* sql`SELECT name, result FROM run_activities WHERE run_id = ${runId} AND result != ${coldStep} ORDER BY name`)
      if (steps.length === 0) return null
      const lines = yield* Effect.forEach(steps, step => encodeStep(step))
      const month = dayOf(yield* Clock.currentTimeMillis).slice(0, 7)
      const segment = yield* writeColdSegment({ directory: path.value.join(stepsDirectory, month), name: `steps-${runId}`, lines })
      const file = path.value.relative(stepsDirectory, segment.file)
      yield* transaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO run_cold_steps (run_id, file, rows, sha256, bytes, archived_at)
            VALUES (${runId}, ${file}, ${segment.rows}, ${segment.sha256}, ${segment.bytes}, ${yield* Clock.currentTimeMillis})
            ON CONFLICT (run_id) DO UPDATE SET file = excluded.file, rows = excluded.rows, sha256 = excluded.sha256, bytes = excluded.bytes,
              archived_at = excluded.archived_at`
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one statement per batch inside one transaction
          for (const batch of chunks(steps, selectBatch))
            yield* sql`UPDATE run_activities SET result = ${coldStep} WHERE run_id = ${runId} AND ${sql.in(
              'name',
              batch.map(step => step.name),
            )}`
        }),
      ).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      const frozen: FrozenSteps = {
        steps: steps.length,
        bytes: steps.reduce((sum, step) => sum + step.result.length, 0),
        segmentBytes: segment.bytes,
      }

      return frozen
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs.value),
      Effect.provideService(Path.Path, path.value),
      Effect.mapError(failed('freezeSteps')),
      Effect.withSpan('run steps freeze', { attributes: { runId } }),
    )

  const thaw = (runId: string) =>
    Effect.gen(function* () {
      const [recorded] = yield* decodeColdSegmentRows(yield* sql`SELECT file, rows, sha256 FROM run_cold_steps WHERE run_id = ${runId}`)
      if (recorded === undefined) {
        // Another read of the same run restored it since this one met the placeholder.
        const cold = yield* sql`SELECT 1 FROM run_activities WHERE run_id = ${runId} AND result = ${coldStep} LIMIT 1`
        if (cold.length === 0) return
        return yield* new JournalError({
          operation: 'thaw',
          message: `run ${runId} has step results moved to a segment, but no segment is recorded for it`,
        })
      }
      const lines = yield* readColdSegment({ ...recorded, file: path.value.join(stepsDirectory, recorded.file) })
      const steps = yield* Effect.forEach(lines, line => decodeStep(line))
      yield* transaction(
        Effect.andThen(
          Effect.forEach(
            steps,
            step => sql`UPDATE run_activities SET result = ${step.result} WHERE run_id = ${runId} AND name = ${step.name} AND result = ${coldStep}`,
            { discard: true },
          ),
          // The row says the results are in the segment; without it the next pass moves them again.
          sql`DELETE FROM run_cold_steps WHERE run_id = ${runId}`,
        ),
      ).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      yield* Effect.logInfo(`runs: restored ${steps.length} step result(s) of ${runId} from ${recorded.file}`)
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs.value),
      Effect.provideService(Path.Path, path.value),
      Effect.mapError(failed('thaw')),
      Effect.withSpan('run steps thaw', { attributes: { runId } }),
    )

  const thawing = (journal: Journal): Journal => ({
    ...journal,
    findActivity: (runId, name) =>
      Effect.flatMap(journal.findActivity(runId, name), found =>
        Option.isSome(found) && found.value === coldStep ? Effect.andThen(thaw(runId), journal.findActivity(runId, name)) : Effect.succeed(found),
      ),
    activities: runId =>
      Effect.flatMap(journal.activities(runId), rows =>
        rows.some(row => row.result === coldStep) ? Effect.andThen(thaw(runId), journal.activities(runId)) : Effect.succeed(rows),
      ),
  })

  const made: RunArchive = { archive, rollup, freezable, measureSteps, freezeSteps, thawing }

  return Option.some(made)
})
