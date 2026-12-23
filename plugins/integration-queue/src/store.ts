import type { Migration } from '@notrecode/storage'
import { ParticipantRef } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { IntegrationEntry, IntegrationPhases, IntegrationStatus, IntegrationStorageFailure } from './contracts.ts'

/**
 * One row per entry, plus the invariant the queue exists for: **one running batch per target**, enforced by SQLite so it
 * holds across processes (`integration_batches`, one row per target). `claimBatch` inserts that row first, so a second
 * process never starts a second landing there, then claims up to `batchSize` entries of the target at once.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-integration-entries',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE integration_entries (
          id TEXT PRIMARY KEY,
          thread TEXT NOT NULL,
          project TEXT NOT NULL,
          base TEXT NOT NULL,
          target TEXT NOT NULL,
          status TEXT NOT NULL,
          run_id TEXT,
          description TEXT,
          requested_by TEXT NOT NULL,
          enqueued_at INTEGER NOT NULL,
          started_at INTEGER,
          settled_at INTEGER,
          check_run_id TEXT,
          conflicts TEXT NOT NULL,
          note TEXT
        )`,
        sql`CREATE INDEX integration_entries_by_target ON integration_entries (target, status, enqueued_at)`,
      ).pipe(
        Effect.andThen(sql`CREATE INDEX integration_entries_by_thread ON integration_entries (thread, enqueued_at)`),
        // The one-landing-per-target invariant: a second `running` row for a target cannot exist, in any process.
        Effect.andThen(sql`CREATE UNIQUE INDEX integration_one_running ON integration_entries (target) WHERE status = 'running'`),
        Effect.asVoid,
      ),
    ),
  },
  {
    id: '002-integration-attempts',
    // A moved base no longer settles the entry failed: the attempts counter bounds the requeues instead.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`ALTER TABLE integration_entries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`.pipe(Effect.asVoid),
    ),
  },
  {
    id: '003-integration-failed-checks',
    // What failed last, so a refusal names the check without opening the receipt and a flake stays visible on the entry.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`ALTER TABLE integration_entries ADD COLUMN failed_checks TEXT NOT NULL DEFAULT '[]'`.pipe(Effect.asVoid),
    ),
  },
  {
    id: '004-integration-batches',
    // A batch runs several entries of one target at once, so the one-row-per-target invariant moves to its own table.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`DROP INDEX IF EXISTS integration_one_running`,
        sql`CREATE TABLE integration_batches (target TEXT PRIMARY KEY, started_at INTEGER NOT NULL)`,
      ).pipe(Effect.andThen(sql`CREATE INDEX integration_entries_by_run ON integration_entries (run_id)`), Effect.asVoid),
    ),
  },
  {
    id: '005-integration-phases',
    // What each phase of a landing took, so "what takes the time from zero to landed" has an answer on the row itself.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`ALTER TABLE integration_entries ADD COLUMN phases TEXT NOT NULL DEFAULT '{}'`.pipe(Effect.asVoid),
    ),
  },
  {
    id: '006-integration-owner',
    /**
     * Who may act on a row, durably. `cancel_requested` is written before anything else a cancel does, so a landing whose
     * driver died between the request and the side effect applies the cancel on recovery instead of landing anyway. The
     * batch row carries a fenced claim (`token`, `expires_at`) and the run it started: only the claim's owner releases it,
     * and a claim that expired without a run is one a dead process left in the claim-to-start gap.
     */
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`ALTER TABLE integration_entries ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0`.pipe(
        Effect.andThen(sql`ALTER TABLE integration_batches ADD COLUMN token TEXT`),
        Effect.andThen(sql`ALTER TABLE integration_batches ADD COLUMN expires_at INTEGER`),
        Effect.andThen(sql`ALTER TABLE integration_batches ADD COLUMN run_id TEXT`),
        Effect.asVoid,
      ),
    ),
  },
  {
    id: '007-integration-expected-source',
    /**
     * The reviewed source a landing may stage, on the row: what a person approved outlives the process that recorded it,
     * because the working copy is compared against it right before the stack rewrites it. Null on an entry nobody
     * pinned, and never written from the workspace afterwards.
     */
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`ALTER TABLE integration_entries ADD COLUMN expected_source_commit TEXT`.pipe(Effect.asVoid),
    ),
  },
  {
    id: '008-integration-queue-order',
    /**
     * Where a person moved a queued entry (`integrations.move`): its sort key in its target's line, null until it is
     * moved, so the line is `coalesce(queue_order, enqueued_at)` and an entry nobody moved keeps its enqueue time.
     */
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE integration_entries ADD COLUMN queue_order REAL`.pipe(Effect.asVoid)),
  },
  {
    id: '009-integration-dismissed',
    /** When a person dismissed a settled entry from its thread's Landing card (`integrations.dismiss`), null until then. */
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE integration_entries ADD COLUMN dismissed_at INTEGER`.pipe(Effect.asVoid)),
  },
  {
    id: '010-integration-fleet-lines',
    /**
     * R5a: an entry the fleet lands, never the local pump: the bookmark its tip is pushed to, that tip, and the ledger seq
     * once it is queued there (null until the hand-over went through).
     */
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE integration_fleet_lines (entry_id TEXT PRIMARY KEY, bookmark TEXT NOT NULL, source_commit TEXT NOT NULL, seq INTEGER)`.pipe(
        Effect.asVoid,
      ),
    ),
  },
  {
    id: '011-integration-fleet-events',
    /**
     * R3a: the fleet ledger (`ledger.tsv`) mirrored into plugin storage, one row per line in file order, keyed by the
     * line's own number. `ledger.tsv` stays the source of truth and the only file the writers touch; this is a copy the
     * two readers answer from. `integration_fleet_import` is the import's cursor: how many complete lines it took, the
     * hash of the last of them (so a truncated or rotated file is caught, not trusted), and the file's stat when it last
     * read it (so an unchanged file is one stat, not one parse).
     */
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE integration_fleet_events (
          ordinal INTEGER PRIMARY KEY,
          seq INTEGER NOT NULL,
          time TEXT NOT NULL,
          bookmark TEXT NOT NULL,
          state TEXT NOT NULL,
          detail TEXT NOT NULL
        )`,
        sql`CREATE INDEX integration_fleet_events_by_seq ON integration_fleet_events (seq, ordinal)`,
      ).pipe(
        Effect.andThen(
          sql`CREATE TABLE integration_fleet_import (id INTEGER PRIMARY KEY CHECK (id = 1), lines INTEGER NOT NULL, hash TEXT NOT NULL, stamp TEXT NOT NULL)`,
        ),
        Effect.asVoid,
      ),
    ),
  },
  {
    id: '012-integration-fleet-files',
    /**
     * R3b-3: the whole-file state the fleet consumer keeps beside the queue (`lane<n>`, the local lease book
     * `leases.json`), one row per file name, when `fleet.state` is `storage`. The file is written after its row as the
     * export; `written` is when the row was, so the newer side wins when the two disagree (landing-queue-state.ts).
     */
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE integration_fleet_files (name TEXT PRIMARY KEY, text TEXT NOT NULL, written INTEGER NOT NULL)`.pipe(Effect.asVoid),
    ),
  },
]

/** A fleet entry's line in the ledger: the entry, plus where its tip went and which seq gates it. */
export interface FleetLine {
  readonly entry: IntegrationEntry
  readonly bookmark: string
  readonly sourceCommit: string
  readonly seq: number | null
}

const FleetLineRow = Schema.Struct({ entry_id: Schema.String, bookmark: Schema.String, source_commit: Schema.String, seq: Schema.NullOr(Schema.Number) })

const storageFailure = (cause: { readonly message: string }) =>
  new IntegrationStorageFailure({
    message: `integration entries could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

const Row = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  project: Schema.String,
  base: Schema.String,
  target: Schema.String,
  status: IntegrationStatus,
  attempts: Schema.Number,
  run_id: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  requested_by: Schema.String,
  enqueued_at: Schema.Number,
  started_at: Schema.NullOr(Schema.Number),
  settled_at: Schema.NullOr(Schema.Number),
  check_run_id: Schema.NullOr(Schema.String),
  conflicts: Schema.String,
  failed_checks: Schema.String,
  note: Schema.NullOr(Schema.String),
  phases: Schema.String,
  expected_source_commit: Schema.NullOr(Schema.String),
  queue_order: Schema.NullOr(Schema.Number),
})
type Row = typeof Row.Type

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const decodeStrings = Schema.decodeUnknownEffect(Schema.Array(Schema.String))

/** `requested_by`, `conflicts`, `failed_checks` and `phases` are JSON text so a row stays readable; all decode through their Schemas. */
const toEntry = Effect.fn('to entry')(function* (row: Row) {
  const requestedBy = yield* decodeJson(row.requested_by).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ParticipantRef)))
  const conflicts = yield* decodeJson(row.conflicts).pipe(Effect.flatMap(decodeStrings))
  const failedChecks = yield* decodeJson(row.failed_checks).pipe(Effect.flatMap(decodeStrings))
  const phases = yield* decodeJson(row.phases).pipe(Effect.flatMap(Schema.decodeUnknownEffect(IntegrationPhases)))

  return {
    id: row.id,
    thread: row.thread,
    project: row.project,
    base: row.base,
    target: row.target,
    status: row.status,
    attempts: row.attempts,
    runId: row.run_id,
    description: row.description,
    requestedBy,
    enqueuedAt: row.enqueued_at,
    startedAt: row.started_at,
    settledAt: row.settled_at,
    checkRunId: row.check_run_id,
    conflicts: [...conflicts],
    failedChecks: [...failedChecks],
    note: row.note,
    phases,
    expectedSourceCommit: row.expected_source_commit,
    order: row.queue_order ?? row.enqueued_at,
  } satisfies IntegrationEntry
})

export interface EntryFilter {
  readonly thread?: string | undefined
  readonly target?: string | undefined
  readonly status?: ReadonlyArray<IntegrationStatus> | undefined
  readonly dismissed?: boolean | undefined
  readonly limit?: number | undefined
}

/** The fence a claim holds: the token its owner renews and releases by, and when the claim stops being believed. */
export interface ClaimFence {
  readonly token: string
  readonly expiresAt: number
}

/** A target's batch row: who claimed it, until when, and the run that claim started (null while none exists). */
export interface TargetClaim {
  readonly target: string
  readonly token: string | null
  readonly expiresAt: number | null
  readonly runId: string | null
}

const ClaimRow = Schema.Struct({
  target: Schema.String,
  token: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.Number),
  run_id: Schema.NullOr(Schema.String),
})

export const makeEntryStore = (sql: SqlClient.SqlClient) => {
  // The fleet lands its own entries: the pump never claims, recovers or drains one.
  const localOnly = sql`id NOT IN (SELECT entry_id FROM integration_fleet_lines)`

  const read = (rows: Effect.Effect<ReadonlyArray<Row>, unknown>) =>
    rows.pipe(
      Effect.flatMap(rows => Effect.forEach(rows, toEntry)),
      Effect.mapError(error => storageFailure({ message: error instanceof Error ? error.message : String(error) })),
    )

  const insert = (entry: IntegrationEntry) =>
    sql`INSERT INTO integration_entries (id, thread, project, base, target, status, attempts, run_id, description, requested_by, enqueued_at,
        started_at, settled_at, check_run_id, conflicts, failed_checks, note, phases, expected_source_commit)
      VALUES (${entry.id}, ${entry.thread}, ${entry.project}, ${entry.base}, ${entry.target}, ${entry.status}, ${entry.attempts}, ${entry.runId},
        ${entry.description}, ${JSON.stringify(entry.requestedBy)}, ${entry.enqueuedAt}, ${entry.startedAt}, ${entry.settledAt},
        ${entry.checkRunId}, ${JSON.stringify(entry.conflicts)}, ${JSON.stringify(entry.failedChecks)}, ${entry.note},
        ${JSON.stringify(entry.phases ?? {})}, ${entry.expectedSourceCommit ?? null})`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** Records an entry the fleet lands with its line, in one transaction, so no pump ever claims it in between. */
  const insertFleet = (entry: IntegrationEntry, line: { readonly bookmark: string; readonly sourceCommit: string }) =>
    sql
      .withTransaction(
        Effect.andThen(
          insert(entry),
          sql`INSERT INTO integration_fleet_lines (entry_id, bookmark, source_commit, seq) VALUES (${entry.id}, ${line.bookmark}, ${line.sourceCommit}, NULL)`,
        ),
      )
      .pipe(
        Effect.asVoid,
        Effect.mapError(error => (error instanceof IntegrationStorageFailure ? error : storageFailure(error))),
      )

  /** Marks a fleet entry handed over: its ledger seq, and `running` while the fleet gates it. */
  const handedOver = (id: string, seq: number, now: number) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE integration_fleet_lines SET seq = ${seq} WHERE entry_id = ${id}`
          return yield* read(
            sql`UPDATE integration_entries SET status = 'running', started_at = ${now}, attempts = attempts + 1, note = NULL
              WHERE id = ${id} AND status = 'queued' RETURNING *`,
          )
        }),
      )
      .pipe(
        Effect.map(rows => rows[0]),
        Effect.mapError(error => (error instanceof IntegrationStorageFailure ? error : storageFailure(error))),
      )

  /** Rewrites the note of an entry still in flight: why a fleet hand-over waits. */
  const noteInFlight = (id: string, note: string) =>
    read(sql`UPDATE integration_entries SET note = ${note} WHERE id = ${id} AND status IN ('queued', 'running') RETURNING *`).pipe(Effect.map(rows => rows[0]))

  /** The fleet line of one entry, settled or not. */
  const fleetLine = (id: string) =>
    sql`SELECT * FROM integration_fleet_lines WHERE entry_id = ${id}`.pipe(
      Effect.flatMap(rows => Effect.forEach(rows, row => Schema.decodeUnknownEffect(FleetLineRow)(row))),
      Effect.map(rows => rows[0]),
      Effect.mapError(storageFailure),
    )

  const linesOf = (entries: ReadonlyArray<IntegrationEntry>) =>
    Effect.forEach(entries, entry =>
      Effect.map(fleetLine(entry.id), (row): ReadonlyArray<FleetLine> =>
        row === undefined ? [] : [{ entry, bookmark: row.bookmark, sourceCommit: row.source_commit, seq: row.seq }],
      ),
    ).pipe(Effect.map(lines => lines.flat()))

  /** Every fleet entry still in flight, oldest first: what a settle reads the ledger for. */
  const fleetLinesInFlight = () =>
    Effect.flatMap(
      read(
        sql`SELECT * FROM integration_entries WHERE status IN ('queued', 'running')
          AND id IN (SELECT entry_id FROM integration_fleet_lines) ORDER BY enqueued_at, rowid`,
      ),
      linesOf,
    )

  const isLatestOfThread = sql`NOT EXISTS (SELECT 1 FROM integration_entries newer
    WHERE newer.thread = integration_entries.thread AND newer.rowid > integration_entries.rowid)`

  /**
   * Fleet entries refused since `since` that are still their thread's latest: the consumer can excuse a refusal and gate
   * that seq again, so a settle reads their ledger lines too.
   */
  const fleetLinesRefused = (since: number) =>
    Effect.flatMap(
      read(
        sql`SELECT * FROM integration_entries WHERE status = 'refused' AND settled_at >= ${since} AND ${isLatestOfThread}
          AND id IN (SELECT entry_id FROM integration_fleet_lines WHERE seq IS NOT NULL) ORDER BY enqueued_at, rowid`,
      ),
      linesOf,
    )

  /** Puts a refused fleet entry back in flight, while no newer entry of its thread exists: its seq gates again. */
  const reopen = (id: string, note: string) =>
    read(
      sql`UPDATE integration_entries SET status = 'running', settled_at = NULL, dismissed_at = NULL, note = ${note}, failed_checks = '[]'
        WHERE id = ${id} AND status = 'refused' AND ${isLatestOfThread} RETURNING *`,
    ).pipe(Effect.map(rows => rows[0]))

  const get = (id: string) => Effect.map(read(sql`SELECT * FROM integration_entries WHERE id = ${id}`), rows => rows[0])

  /**
   * The entries whose id starts with `prefix`, oldest first. The pattern is literal (a uuid has no `%`/`_`, and an
   * escaped one still does not), so a caller cannot widen it.
   */
  const matching = (prefix: string) =>
    read(
      sql`SELECT * FROM integration_entries WHERE id LIKE ${`${prefix.replace(/[\\%_]/g, match => `\\${match}`)}%`} ESCAPE '\\'
        ORDER BY enqueued_at, rowid LIMIT 10`,
    )

  const list = (filter: EntryFilter) =>
    read(
      sql`SELECT * FROM integration_entries WHERE ${sql.and([
        ...(filter.thread === undefined ? [] : [sql`thread = ${filter.thread}`]),
        ...(filter.target === undefined ? [] : [sql`target = ${filter.target}`]),
        ...(filter.status === undefined ? [] : [sql.in('status', filter.status)]),
        ...(filter.dismissed === undefined ? [] : [filter.dismissed ? sql`dismissed_at IS NOT NULL` : sql`dismissed_at IS NULL`]),
        sql`1 = 1`,
      ])} ORDER BY coalesce(queue_order, enqueued_at), rowid LIMIT ${filter.limit ?? 100}`,
    )

  /** Marks every settled entry of `thread` nobody dismissed yet as dismissed at `now`; answers those entries. */
  const dismiss = (thread: string, now: number) =>
    read(
      sql`UPDATE integration_entries SET dismissed_at = ${now}
        WHERE thread = ${thread} AND dismissed_at IS NULL AND status NOT IN ('queued', 'running') RETURNING *`,
    )

  /** The entry a thread still has in flight (`queued` or `running`), if any: enqueue is idempotent on it. */
  const active = (thread: string) =>
    Effect.map(
      read(
        sql`SELECT * FROM integration_entries WHERE thread = ${thread} AND status IN ('queued', 'running')
          ORDER BY enqueued_at DESC, rowid DESC LIMIT 1`,
      ),
      rows => rows[0],
    )

  const targetsWithQueued = () =>
    sql<{ readonly target: string }>`SELECT DISTINCT target FROM integration_entries WHERE status = 'queued' AND ${localOnly}`.pipe(
      Effect.map(rows => rows.map(row => row.target)),
      Effect.mapError(storageFailure),
    )

  const running = () => read(sql`SELECT * FROM integration_entries WHERE status = 'running' AND ${localOnly} ORDER BY enqueued_at, rowid`)

  /**
   * Claims up to `limit` queued entries of `target`, oldest first, unless a batch already runs there. The batch row is
   * inserted first: its primary key is the invariant, so a second process reads an empty claim instead of racing. The
   * whole claim is one transaction, so a claim never sits half-written: either the batch row and its entries are both
   * there, or neither is. A batch that found nothing queued clears its own row here, and the rows come back in the
   * selected order (`enqueued_at, rowid`) rather than in whatever order SQLite returned the `UPDATE`.
   *
   * A claim is fenced when the caller passes one: its token is the only way to renew or release it, so a process that
   * lost its claim (an expired lease another process took over) cannot unlink the winner's.
   */
  const claimBatch = (target: string, limit: number, now: number, fence?: ClaimFence) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const claimed = yield* sql<{ readonly target: string }>`INSERT INTO integration_batches (target, started_at, token, expires_at)
            VALUES (${target}, ${now}, ${fence?.token ?? null}, ${fence?.expiresAt ?? null})
            ON CONFLICT (target) DO NOTHING RETURNING target`
          if (claimed.length === 0) return [] satisfies ReadonlyArray<IntegrationEntry>
          const selected = (yield* sql<{ readonly id: string }>`SELECT id FROM integration_entries
              WHERE target = ${target} AND status = 'queued' AND ${localOnly} ORDER BY coalesce(queue_order, enqueued_at), rowid LIMIT ${limit}`).map(
            row => row.id,
          )
          if (selected.length === 0) {
            yield* sql`DELETE FROM integration_batches WHERE target = ${target}`
            return [] satisfies ReadonlyArray<IntegrationEntry>
          }
          const updated = yield* read(
            sql`UPDATE integration_entries SET status = 'running', started_at = ${now}, attempts = attempts + 1
              WHERE ${sql.in('id', selected)} RETURNING *`,
          )

          const byId = new Map(updated.map(row => [row.id, row]))
          return selected.flatMap(id => {
            const row = byId.get(id)
            return row === undefined ? [] : [row]
          })
        }),
      )
      .pipe(Effect.mapError(storageFailure))

  /**
   * Puts `target`'s queued entries in the order `ids` names, in one transaction: the line's existing sort keys are kept
   * (made strictly increasing) and dealt out in the new order, so an entry enqueued later still lands behind the line.
   * Answers the queued entries in their new order; an id that is no longer queued there is left where it is.
   */
  const reorder = (target: string, ids: ReadonlyArray<string>) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const line = yield* sql<{ readonly id: string; readonly key: number }>`SELECT id, coalesce(queue_order, enqueued_at) AS key
            FROM integration_entries WHERE target = ${target} AND status = 'queued' ORDER BY coalesce(queue_order, enqueued_at), rowid`
          const queued = new Set(line.map(row => row.id))
          const wanted = ids.filter(id => queued.has(id))
          const order = [...wanted, ...line.map(row => row.id).filter(id => !wanted.includes(id))]
          const keys = line.map(row => row.key).reduce<Array<number>>((sorted, key) => [...sorted, Math.max(key, (sorted.at(-1) ?? -Infinity) + 0.001)], [])
          yield* Effect.forEach(order, (id, index) => sql`UPDATE integration_entries SET queue_order = ${keys[index] ?? 0} WHERE id = ${id}`, {
            discard: true,
          })
          return yield* read(
            sql`SELECT * FROM integration_entries WHERE target = ${target} AND status = 'queued' ORDER BY coalesce(queue_order, enqueued_at), rowid`,
          )
        }),
      )
      .pipe(Effect.mapError(error => (error instanceof IntegrationStorageFailure ? error : storageFailure(error))))

  /** Keeps a held claim believed while the batch it covers still runs: the owner's token is the only key. */
  const renewBatch = (target: string, token: string, expiresAt: number) =>
    sql`UPDATE integration_batches SET expires_at = ${expiresAt} WHERE target = ${target} AND token = ${token}`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(storageFailure),
    )

  /** Records the run a held claim started, so a restart can tell a landing in flight from one that never started. */
  const setBatchRun = (target: string, token: string, runId: string) =>
    sql`UPDATE integration_batches SET run_id = ${runId} WHERE target = ${target} AND token = ${token}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /**
   * Frees the target once its batch ended, so the next claim can start. A target with a `running` entry is not ended:
   * the pump releases on an empty claim too, and a loser of the claim race must not free the batch its winner runs. A
   * fence releases only the claim that fence holds, so an owner whose claim expired cannot unlink the next owner's.
   */
  const releaseBatch = (target: string, token?: string) =>
    sql`DELETE FROM integration_batches WHERE target = ${target}
      ${token === undefined ? sql`` : sql`AND token = ${token}`}
      AND NOT EXISTS (
      SELECT 1 FROM integration_entries WHERE integration_entries.target = integration_batches.target AND status = 'running' AND ${localOnly}
    )`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** The claim one target holds right now, if any: the fence and the run a restart has to reconcile it against. */
  const claimOf = (target: string) =>
    sql`SELECT target, token, expires_at, run_id FROM integration_batches WHERE target = ${target}`.pipe(
      Effect.flatMap(rows => Effect.forEach(rows, row => Schema.decodeUnknownEffect(ClaimRow)(row))),
      Effect.map(rows => {
        const [row] = rows
        return row === undefined ? undefined : ({ target: row.target, token: row.token, expiresAt: row.expires_at, runId: row.run_id } satisfies TargetClaim)
      }),
      Effect.mapError(storageFailure),
    )

  /** Every claim that is past its expiry: a process that stopped renewing it, whatever it was doing. */
  const expiredClaims = (now: number) =>
    sql`SELECT target, token, expires_at, run_id FROM integration_batches
      WHERE expires_at IS NOT NULL AND expires_at <= ${now} ORDER BY started_at`.pipe(
      Effect.flatMap(rows => Effect.forEach(rows, row => Schema.decodeUnknownEffect(ClaimRow)(row))),
      Effect.map(rows => rows.map((row): TargetClaim => ({ target: row.target, token: row.token, expiresAt: row.expires_at, runId: row.run_id }))),
      Effect.mapError(storageFailure),
    )

  /**
   * Also frees claims nothing renews (a target whose entries all settled), before its entries are reconciled. The read
   * comes first, so the usual boot (nothing orphaned) runs no write: a one-shot `notre` command boots every built-in
   * behind a `notre serve` that may hold SQLite's write lock, and a write there stalls the whole command
   * (`apps/cli/test/boot-behind-writer.test.ts`). A claim whose target keeps a `running` entry is never released here.
   */
  const releaseStale = () =>
    sql<{ readonly target: string }>`SELECT target FROM integration_batches WHERE NOT EXISTS (
      SELECT 1 FROM integration_entries WHERE integration_entries.target = integration_batches.target AND status = 'running' AND ${localOnly}
    )`.pipe(
      Effect.flatMap(orphans =>
        orphans.length === 0
          ? Effect.void
          : sql`DELETE FROM integration_batches WHERE NOT EXISTS (
              SELECT 1 FROM integration_entries WHERE integration_entries.target = integration_batches.target AND status = 'running' AND ${localOnly}
            )`.pipe(Effect.asVoid),
      ),
      Effect.mapError(storageFailure),
    )

  /**
   * Records that a person asked for this entry to be cancelled, before the cancel does anything else: a landing whose
   * driver dies after the request applies it on recovery instead of landing anyway. The note says so on the row too, so
   * `notre integrations list` shows a live landing that is on its way out. An already settled row records nothing, so a
   * late request never reopens one.
   */
  const requestCancel = (id: string, note: string) =>
    sql`UPDATE integration_entries SET cancel_requested = 1, note = ${note} WHERE id = ${id} AND status IN ('queued', 'running')`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(storageFailure),
    )

  /** Whether this row carries a cancel nobody applied yet: read before every reconciliation and every claim. */
  const cancelRequested = (id: string) =>
    sql<{ readonly requested: number }>`SELECT cancel_requested AS requested FROM integration_entries WHERE id = ${id}`.pipe(
      Effect.map(rows => (rows[0]?.requested ?? 0) === 1),
      Effect.mapError(storageFailure),
    )

  const setRunIds = (ids: ReadonlyArray<string>, runId: string) =>
    sql`UPDATE integration_entries SET run_id = ${runId} WHERE status = 'running' AND ${sql.in('id', ids)}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** Settles one entry once: a replay, or a second process, settles nothing twice. */
  const settle = (input: {
    readonly id: string
    readonly status: IntegrationStatus
    readonly note: string | null
    readonly conflicts: ReadonlyArray<string>
    readonly checkRunId: string | null
    readonly failedChecks?: ReadonlyArray<string> | undefined
    /** What the landing spent per phase: the one write this settle already does carries it, no other. */
    readonly phases?: IntegrationPhases | undefined
    readonly now: number
  }) =>
    read(
      sql`UPDATE integration_entries SET status = ${input.status}, note = ${input.note}, conflicts = ${JSON.stringify([...input.conflicts])},
        failed_checks = COALESCE(${input.failedChecks === undefined ? null : JSON.stringify([...input.failedChecks])}, failed_checks),
        check_run_id = ${input.checkRunId}, settled_at = ${input.now},
        phases = COALESCE(${input.phases === undefined ? null : JSON.stringify(input.phases)}, phases)
        WHERE id = ${input.id} AND status IN ('queued', 'running')
        RETURNING *`,
    ).pipe(Effect.map(rows => rows[0]))

  /**
   * Puts a running entry back in line without spending another attempt yet (the claim counts it). The row keeps its `enqueued_at`, so a requeued entry
   * does not jump ahead of the entries that were already waiting, and its run id is cleared so the next claim starts a
   * fresh run. A replay, or a second process, requeues nothing twice.
   */
  const requeue = (input: { readonly id: string; readonly note: string | null }) =>
    read(
      sql`UPDATE integration_entries SET status = 'queued', started_at = NULL, settled_at = NULL,
        note = ${input.note}
        WHERE id = ${input.id} AND status = 'running'
        RETURNING *`,
    ).pipe(Effect.map(rows => rows[0]))

  return {
    insert,
    insertFleet,
    handedOver,
    noteInFlight,
    fleetLine,
    fleetLinesInFlight,
    fleetLinesRefused,
    reopen,
    get,
    matching,
    list,
    dismiss,
    active,
    targetsWithQueued,
    running,
    claimBatch,
    renewBatch,
    setBatchRun,
    releaseBatch,
    claimOf,
    expiredClaims,
    releaseStale,
    requestCancel,
    cancelRequested,
    setRunIds,
    requeue,
    settle,
    reorder,
  }
}
