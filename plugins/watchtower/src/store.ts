import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { isSqlError } from 'effect/sql/SqlError'
import { Commit, FeatureMap, Signal, type WatchtowerRun, WatchtowerStorageFailure } from './contracts.ts'

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-watchtower',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE watchtower_scans (
            id TEXT PRIMARY KEY,
            at INTEGER NOT NULL
          )`,
          sql`CREATE TABLE watchtower_snapshots (
            scan_id TEXT NOT NULL REFERENCES watchtower_scans (id),
            source_id TEXT NOT NULL,
            at INTEGER NOT NULL,
            head TEXT,
            previous_head TEXT,
            commits TEXT NOT NULL,
            changelog TEXT NOT NULL,
            signals TEXT NOT NULL,
            detected TEXT NOT NULL,
            summary TEXT,
            warnings TEXT NOT NULL,
            PRIMARY KEY (scan_id, source_id)
          )`,
          sql`CREATE INDEX watchtower_snapshots_by_source ON watchtower_snapshots (source_id, at DESC)`,
          sql`CREATE TABLE watchtower_reports (
            id TEXT PRIMARY KEY,
            at INTEGER NOT NULL,
            scan_id TEXT,
            featuremap TEXT NOT NULL,
            markdown TEXT NOT NULL
          )`,
        ]),
      ),
    ),
  },
  {
    id: '002-watchtower-runs',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE watchtower_runs (
            id TEXT PRIMARY KEY,
            started_at INTEGER NOT NULL,
            finished_at INTEGER,
            sources_scanned INTEGER NOT NULL DEFAULT 0,
            new_items INTEGER NOT NULL DEFAULT 0,
            report_path TEXT,
            error TEXT
          )`,
          sql`CREATE INDEX watchtower_runs_by_started ON watchtower_runs (started_at DESC)`,
        ]),
      ),
    ),
  },
  {
    id: '003-watchtower-schedule',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE watchtower_schedule (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, missing INTEGER NOT NULL)`),
    ),
  },
  {
    // migration-guard-allow: building the two over 20,000 made-up scans and reports takes 9 ms in memory (2026-12-31), once
    id: '004-watchtower-latest',
    // Reading the ascending index backwards orders both at and the implicit rowid descending.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([sql`CREATE INDEX watchtower_scans_by_at ON watchtower_scans (at)`, sql`CREATE INDEX watchtower_reports_by_at ON watchtower_reports (at)`]),
      ),
    ),
  },
]

const Strings = Schema.Array(Schema.String)

/** What one scan stored for one source; the extracted signals stay, so the feature map rebuilds without re-reading. */
export const Snapshot = Schema.Struct({
  scanId: Schema.String,
  sourceId: Schema.String,
  at: Schema.Number,
  head: Schema.NullOr(Schema.String),
  previousHead: Schema.NullOr(Schema.String),
  commits: Schema.Array(Commit),
  changelog: Strings,
  signals: Schema.Array(Signal),
  detected: Strings,
  summary: Schema.NullOr(Schema.String),
  warnings: Strings,
})
export type Snapshot = typeof Snapshot.Type

const SnapshotRow = Schema.Struct({
  scan_id: Schema.String,
  source_id: Schema.String,
  at: Schema.Number,
  head: Schema.NullOr(Schema.String),
  previous_head: Schema.NullOr(Schema.String),
  commits: Schema.fromJsonString(Schema.Array(Commit)),
  changelog: Schema.fromJsonString(Strings),
  signals: Schema.fromJsonString(Schema.Array(Signal)),
  detected: Schema.fromJsonString(Strings),
  summary: Schema.NullOr(Schema.String),
  warnings: Schema.fromJsonString(Strings),
})
const decodeSnapshots = Schema.decodeUnknownEffect(Schema.Array(SnapshotRow))
const encodeSnapshot = Schema.encodeEffect(SnapshotRow)

const ScanRow = Schema.Struct({ id: Schema.String, at: Schema.Number })
const decodeScans = Schema.decodeUnknownEffect(Schema.Array(ScanRow))

const ReportRow = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  scan_id: Schema.NullOr(Schema.String),
  featuremap: Schema.fromJsonString(FeatureMap),
})
const decodeReports = Schema.decodeUnknownEffect(Schema.Array(ReportRow))
const encodeFeatureMap = Schema.encodeEffect(Schema.fromJsonString(FeatureMap))

export interface StoredReport {
  readonly id: string
  readonly at: number
  readonly scanId: string | null
  readonly featuremap: FeatureMap
}

const RunRow = Schema.Struct({
  id: Schema.String,
  started_at: Schema.Number,
  finished_at: Schema.NullOr(Schema.Number),
  sources_scanned: Schema.Number,
  new_items: Schema.Number,
  report_path: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
})
const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(RunRow))

const toRun = (row: typeof RunRow.Type): WatchtowerRun => ({
  id: row.id,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  sourcesScanned: row.sources_scanned,
  newItems: row.new_items,
  reportPath: row.report_path,
  error: row.error,
})

const runColumns = 'id, started_at, finished_at, sources_scanned, new_items, report_path, error'

const storageFailure = (error: { readonly message: string }) => {
  // The SQLite adapter keeps the driver's words under `reason.cause`, and `message` is only "Failed to execute
  // statement": a full disk reads as a broken database without this, and the hint then points at the wrong cause.
  const driver = isSqlError(error) ? error.reason.cause : null
  const detail = driver instanceof Error && driver.message !== '' && driver.message !== error.message ? ` (${driver.message})` : ''
  return new WatchtowerStorageFailure({
    message: `the watchtower database could not be read or written: ${error.message}${detail}`,
    hint: 'run `notre doctor` to check the data folder is writable and has free space, then retry; earlier scans are unchanged',
  })
}

const toSnapshot = (row: typeof SnapshotRow.Type): Snapshot => ({
  scanId: row.scan_id,
  sourceId: row.source_id,
  at: row.at,
  head: row.head,
  previousHead: row.previous_head,
  commits: row.commits,
  changelog: row.changelog,
  signals: row.signals,
  detected: row.detected,
  summary: row.summary,
  warnings: row.warnings,
})

const snapshotColumns = 'scan_id, source_id, at, head, previous_head, commits, changelog, signals, detected, summary, warnings'

export const makeStore = (sql: SqlClient.SqlClient) => {
  const snapshots = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) =>
    query.pipe(
      Effect.flatMap(decodeSnapshots),
      Effect.map(rows => rows.map(toSnapshot)),
      Effect.mapError(storageFailure),
    )

  return {
    /** Records a scan and all its snapshots in one transaction, so a reader never sees half a scan. */
    saveScan: (scan: { readonly id: string; readonly at: number; readonly snapshots: ReadonlyArray<Snapshot> }) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO watchtower_scans (id, at) VALUES (${scan.id}, ${scan.at})`
        yield* Effect.forEach(
          scan.snapshots,
          snapshot =>
            Effect.flatMap(
              encodeSnapshot({
                scan_id: snapshot.scanId,
                source_id: snapshot.sourceId,
                at: snapshot.at,
                head: snapshot.head,
                previous_head: snapshot.previousHead,
                commits: snapshot.commits,
                changelog: snapshot.changelog,
                signals: snapshot.signals,
                detected: snapshot.detected,
                summary: snapshot.summary,
                warnings: snapshot.warnings,
              }),
              row => sql`INSERT INTO watchtower_snapshots (scan_id, source_id, at, head, previous_head, commits, changelog, signals, detected, summary, warnings)
                VALUES (${row.scan_id}, ${row.source_id}, ${row.at}, ${row.head}, ${row.previous_head}, ${row.commits}, ${row.changelog}, ${row.signals}, ${row.detected}, ${row.summary}, ${row.warnings})`,
            ),
          { discard: true },
        )
      }).pipe(sql.withTransaction, Effect.asVoid, Effect.mapError(storageFailure)),

    setSummary: (options: { readonly scanId: string; readonly sourceId: string; readonly summary: string }) =>
      sql`UPDATE watchtower_snapshots SET summary = ${options.summary} WHERE scan_id = ${options.scanId} AND source_id = ${options.sourceId}`.pipe(
        Effect.asVoid,
        Effect.mapError(storageFailure),
      ),

    lastScan: () =>
      // whole-table-read: the reverse walk of watchtower_scans_by_at stops after one row. See latest.test.ts.
      sql`SELECT id, at FROM watchtower_scans ORDER BY at DESC, rowid DESC LIMIT 1`.pipe(
        Effect.flatMap(decodeScans),
        Effect.map(rows => rows[0] ?? null),
        Effect.mapError(storageFailure),
      ),

    /** The newest snapshot of every source that has one. */
    latestSnapshots: () =>
      snapshots(
        sql.unsafe(
          `SELECT ${snapshotColumns} FROM watchtower_snapshots AS s
           WHERE s.rowid = (SELECT rowid FROM watchtower_snapshots WHERE source_id = s.source_id ORDER BY at DESC, rowid DESC LIMIT 1)`,
        ),
      ),

    /** The newest snapshot of each source taken at or before `scanId`'s time; used to diff against a report. */
    snapshotsAt: (at: number) =>
      snapshots(
        sql.unsafe(
          `SELECT ${snapshotColumns} FROM watchtower_snapshots AS s
           WHERE s.rowid = (SELECT rowid FROM watchtower_snapshots WHERE source_id = s.source_id AND at <= ? ORDER BY at DESC, rowid DESC LIMIT 1)`,
          [at],
        ),
      ),

    /** Every snapshot taken after `at`, oldest first. */
    snapshotsAfter: (at: number) => snapshots(sql.unsafe(`SELECT ${snapshotColumns} FROM watchtower_snapshots WHERE at > ? ORDER BY at ASC, rowid ASC`, [at])),

    saveReport: (report: {
      readonly id: string
      readonly at: number
      readonly scanId: string | null
      readonly featuremap: FeatureMap
      readonly markdown: string
    }) =>
      Effect.gen(function* () {
        const featuremap = yield* encodeFeatureMap(report.featuremap)
        yield* sql`INSERT INTO watchtower_reports (id, at, scan_id, featuremap, markdown)
          VALUES (${report.id}, ${report.at}, ${report.scanId}, ${featuremap}, ${report.markdown})`
      }).pipe(Effect.mapError(storageFailure)),

    lastReport: () =>
      // whole-table-read: the reverse walk of watchtower_reports_by_at stops after one row. See latest.test.ts.
      sql`SELECT id, at, scan_id, featuremap FROM watchtower_reports ORDER BY at DESC, rowid DESC LIMIT 1`.pipe(
        Effect.flatMap(decodeReports),
        Effect.map((rows): StoredReport | null => {
          const row = rows[0]
          return row === undefined ? null : { id: row.id, at: row.at, scanId: row.scan_id, featuremap: row.featuremap }
        }),
        Effect.mapError(storageFailure),
      ),

    /** Opens a receipt the moment a scheduled run starts, so a run that crashes still leaves a trace. */
    startRun: (run: { readonly id: string; readonly startedAt: number }) =>
      sql`INSERT INTO watchtower_runs (id, started_at) VALUES (${run.id}, ${run.startedAt})`.pipe(Effect.asVoid, Effect.mapError(storageFailure)),

    /** Closes a receipt: what the run did, and why it failed when it did. */
    finishRun: (run: {
      readonly id: string
      readonly finishedAt: number
      readonly sourcesScanned: number
      readonly newItems: number
      readonly reportPath: string | null
      readonly error: string | null
    }) =>
      sql`UPDATE watchtower_runs
        SET finished_at = ${run.finishedAt}, sources_scanned = ${run.sourcesScanned}, new_items = ${run.newItems}, report_path = ${run.reportPath}, error = ${run.error}
        WHERE id = ${run.id}`.pipe(Effect.asVoid, Effect.mapError(storageFailure)),

    /** The receipts, newest first. */
    runs: (limit: number) =>
      sql.unsafe(`SELECT ${runColumns} FROM watchtower_runs ORDER BY started_at DESC, rowid DESC LIMIT ?`, [limit]).pipe(
        Effect.flatMap(decodeRuns),
        Effect.map(rows => rows.map(toRun)),
        Effect.mapError(storageFailure),
      ),
  }
}
