import type { PinRef } from '@notrecode/kernel/kernel-service'
import { type Migration, rewriteInBatches, transaction } from '@notrecode/storage'
import { Array, Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ApprovalRemember } from './approval.ts'
import { JournalError, RunEventBody, StaleEpoch, RunStates } from './contracts.ts'
import { StoredView } from './run-machine.ts'
import { CompensationState, RunState, StoppedBy } from './run-schemas.ts'
import { listsStoredOnce, sharedPin, sharedValueMigrations, splitRecord, wholeRecord } from './shared-values.ts'

const statements = (...texts: ReadonlyArray<string>): Migration['run'] =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.forEach(texts, text => sql.unsafe(text), { discard: true }))

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-journal',
    run: statements(
      `CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        thread_id TEXT,
        input TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        state TEXT NOT NULL,
        pin_identity TEXT NOT NULL,
        pin_plugins TEXT NOT NULL,
        epoch INTEGER NOT NULL DEFAULT 0,
        output TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX runs_state ON runs (state, updated_at)`,
      `CREATE INDEX runs_thread ON runs (thread_id, updated_at)`,
      `CREATE TABLE run_activities (
        run_id TEXT NOT NULL,
        name TEXT NOT NULL,
        result TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        committed_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, name)
      ) WITHOUT ROWID`,
      `CREATE TABLE run_signals (
        run_id TEXT NOT NULL,
        signal_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        consumed_at INTEGER,
        PRIMARY KEY (run_id, signal_id)
      ) WITHOUT ROWID`,
      `CREATE TABLE run_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        body TEXT NOT NULL
      )`,
      `CREATE INDEX run_events_run ON run_events (run_id, seq)`,
    ),
  },
  {
    id: '002-waits',
    run: statements(
      `CREATE TABLE run_waits (
        run_id TEXT NOT NULL,
        key TEXT NOT NULL,
        kind TEXT NOT NULL,
        due_at INTEGER,
        event TEXT,
        created_at INTEGER NOT NULL,
        settled_at INTEGER,
        PRIMARY KEY (run_id, key)
      ) WITHOUT ROWID`,
      `CREATE INDEX run_waits_due ON run_waits (settled_at, due_at)`,
      `CREATE INDEX run_waits_event ON run_waits (event, settled_at)`,
    ),
  },
  {
    id: '003-lease',
    run: statements(`ALTER TABLE runs ADD COLUMN owner TEXT`, `ALTER TABLE runs ADD COLUMN lease_until INTEGER`),
  },
  {
    id: '004-sagas-and-children',
    run: statements(
      `ALTER TABLE runs ADD COLUMN parent_run_id TEXT`,
      `ALTER TABLE runs ADD COLUMN compensation TEXT`,
      `ALTER TABLE runs ADD COLUMN compensation_error TEXT`,
      `CREATE INDEX runs_parent ON runs (parent_run_id, created_at)`,
      `CREATE INDEX runs_compensation ON runs (compensation)`,
      `ALTER TABLE run_activities ADD COLUMN compensable INTEGER NOT NULL DEFAULT 0`,
    ),
  },
  {
    // What each step depended on (runs.record); a retried step replaces its entry. Insertion order is step order.
    id: '005-records',
    run: statements(`CREATE TABLE run_records (
        run_id TEXT NOT NULL,
        name TEXT NOT NULL,
        at INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (run_id, name)
      )`),
  },
  {
    // The run's absolute deadline (start + timeout): parked runs past it are cancelled by the timer, a running one by
    // the drive racing it. Absolute and journaled, so it survives a restart and a later clock move still fires it.
    id: '006-run-timeouts',
    run: statements(
      'ALTER TABLE runs ADD COLUMN timeout_millis INTEGER',
      'ALTER TABLE runs ADD COLUMN deadline_at INTEGER',
      'CREATE INDEX runs_deadline ON runs (deadline_at) WHERE deadline_at IS NOT NULL',
    ),
  },
  {
    // The project a run acts on, recorded at start from the caller's project scope. Null for runs started before this
    // column existed: their project is their thread's, which recovery reads (chunk H of plans/thin-client.md).
    id: '007-run-project',
    run: statements('ALTER TABLE runs ADD COLUMN project TEXT', 'CREATE INDEX runs_project ON runs (project, state, updated_at)'),
  },
  {
    // How many times recovery redrove this run after a restart. In the run's own row, so the count a cap needs survives
    // every restart instead of resetting with the process that crashed.
    id: '008-redrive-cap',
    run: statements('ALTER TABLE runs ADD COLUMN redrives INTEGER NOT NULL DEFAULT 0'),
  },
  {
    // At most one live run per exclusive key (one sync pass per binding): the partial index admits a second run only
    // once the first settled, atomically, so two processes starting a pass at once cannot both win.
    id: '009-exclusive-key',
    run: statements(
      'ALTER TABLE runs ADD COLUMN exclusive_key TEXT',
      `CREATE UNIQUE INDEX runs_exclusive_live ON runs (exclusive_key) WHERE exclusive_key IS NOT NULL AND state NOT IN ('completed', 'failed', 'cancelled')`,
    ),
  },
  {
    // A parked pass (waiting, waiting for approval, paused) frees its key too: one stuck pass must not block the binding.
    // Only a run being driven, or about to be, holds it.
    id: '010-exclusive-key-driven',
    run: statements(
      'DROP INDEX runs_exclusive_live',
      `CREATE UNIQUE INDEX runs_exclusive_driven ON runs (exclusive_key) WHERE exclusive_key IS NOT NULL AND state IN ('queued', 'running')`,
    ),
  },
  {
    // A handover releases a run with no redrive spent (`handed_over`), and a redrive that got past the point it died at
    // resets the streak (`redrive_point`: the run's committed activity count at the last counted redrive).
    id: '011-redrive-progress',
    run: statements(
      'ALTER TABLE runs ADD COLUMN handed_over INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE runs ADD COLUMN redrive_point INTEGER NOT NULL DEFAULT 0',
    ),
  },
  {
    // The plugin ids a run's drives called into; null for a run that has not recorded them, which recovery treats as
    // depending on every plugin it pinned.
    id: '012-run-dependencies',
    run: statements('ALTER TABLE runs ADD COLUMN depends_on TEXT'),
  },
  {
    // An event signalled to a run before it parks on it: one per (run, event), taken by the run's next wait for it.
    id: '013-latched-events',
    run: statements(
      `CREATE TABLE run_latched_events (
        run_id TEXT NOT NULL,
        event TEXT NOT NULL,
        by TEXT NOT NULL,
        data TEXT,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, event)
      )`,
    ),
  },
  {
    // What a prune archived before deleting (`run-archive.ts`), and how many runs of each kind settled each day, so the
    // history outlives the rows.
    id: '014-run-archive',
    run: statements(
      `CREATE TABLE run_archive_segments (
        file TEXT PRIMARY KEY,
        run_ids TEXT NOT NULL,
        rows INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        archived_at INTEGER NOT NULL
      )`,
      `CREATE TABLE runs_daily (
        day TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        runs INTEGER NOT NULL,
        PRIMARY KEY (day, kind, state)
      ) WITHOUT ROWID`,
    ),
  },
  {
    id: '015-cold-steps',
    run: statements(
      `CREATE TABLE run_cold_steps (
        run_id TEXT PRIMARY KEY,
        file TEXT NOT NULL,
        rows INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        archived_at INTEGER NOT NULL
      ) WITHOUT ROWID`,
    ),
  },
  // When a run last did new work: a step it had not reported before. A re-drive's claim and its replayed steps
  // leave it, unlike `updated_at`, which every claim bumps. The backfill rewrites the runs table in rowid batches.
  rewriteInBatches({
    id: '016-run-last-activity',
    table: 'runs',
    prepare: statements('ALTER TABLE runs ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0'),
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        sql`UPDATE runs SET last_activity_at = updated_at WHERE rowid > ${after} AND rowid <= ${upTo}`.pipe(Effect.asVoid),
      ),
  }),
  {
    // The newest runs of the whole installation (`runs.list` naming no thread) and the runs one process drives
    // (`runs.driving`): each read and sorted every run ever kept to answer a page of them.
    // migration-guard-allow: reading these columns of the 13,500 runs of a busy installation takes 29 ms (2026-12-23), so each build holds the lock that long
    id: '017-runs-newest-and-driven',
    run: statements('CREATE INDEX runs_newest ON runs (updated_at DESC, run_id)', 'CREATE INDEX runs_driven ON runs (owner, run_id) WHERE owner IS NOT NULL'),
  },
  {
    // The servers of this home that take the runs a short command leaves, one row per live generation.
    id: '018-run-takers',
    run: statements('CREATE TABLE run_takers (taker TEXT PRIMARY KEY, pid INTEGER NOT NULL, seen_at INTEGER NOT NULL) WITHOUT ROWID'),
  },
  {
    // Why no process here may drive a run (its project's settings are others), and the settings each server applies.
    id: '019-run-held-back',
    run: statements('ALTER TABLE runs ADD COLUMN held_back TEXT', 'ALTER TABLE run_takers ADD COLUMN settings TEXT'),
  },
  {
    // When a run whose project's settings could not be read is checked again, and how often it was; null: it waits for a person.
    id: '020-run-held-again',
    run: statements('ALTER TABLE runs ADD COLUMN held_again_at INTEGER', 'ALTER TABLE runs ADD COLUMN held_tries INTEGER NOT NULL DEFAULT 0'),
  },
  {
    // The AI account a turn really runs on. Its input only holds the one asked for, or the one the thread's earlier
    // session ran as, and a turn moves off both (a spent plan, a refusal, a person's pick).
    id: '021-run-account',
    run: statements('ALTER TABLE runs ADD COLUMN account TEXT'),
  },
  {
    // A thread's newest run of one kind (the sidebar's counts ask it for every thread): without the kind in the index, a
    // thread that never ran that kind read all its runs.
    // migration-guard-allow: on the 19,424 runs of a busy installation the build takes 99 ms warm and 3.6 s from a cold disk (2026-12-24), once
    id: '022-runs-thread-kind',
    run: statements('CREATE INDEX runs_thread_kind ON runs (thread_id, kind, updated_at)'),
  },
  {
    // The plugins each server runs on, so a command never records an answer for a run none of them can continue.
    id: '023-run-taker-plugins',
    run: statements('ALTER TABLE run_takers ADD COLUMN pin TEXT'),
  },
  {
    // The agent turns waiting for a run slot on any server of this home, each until its server last said it still waits.
    id: '024-run-line',
    run: statements(
      'CREATE TABLE run_line (run_id TEXT PRIMARY KEY, goes_first INTEGER NOT NULL, created_at INTEGER NOT NULL, until INTEGER NOT NULL) WITHOUT ROWID',
    ),
  },
  // The steps that declared how to undo them, almost none: recovery read the stored steps of every failed run to find them.
  // The triggers keep the table right, also for a step the server being replaced still writes. A completed run is over for
  // good and recovery never asks about it, so only the other runs' steps are read. `runs_state` finds those runs: from the
  // row itself, the state lies behind the run's input and snapshot.
  rewriteInBatches({
    id: '025-run-undo-steps',
    table: 'runs',
    batchSize: 100,
    prepare: statements(
      'CREATE TABLE run_undo_steps (run_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (run_id, name)) WITHOUT ROWID',
      `CREATE TRIGGER run_undo_steps_added AFTER INSERT ON run_activities WHEN NEW.compensable = 1 BEGIN
        INSERT OR IGNORE INTO run_undo_steps (run_id, name) VALUES (NEW.run_id, NEW.name);
      END`,
      `CREATE TRIGGER run_undo_steps_removed AFTER DELETE ON run_activities WHEN OLD.compensable = 1 BEGIN
        DELETE FROM run_undo_steps WHERE run_id = OLD.run_id AND name = OLD.name;
      END`,
      `CREATE TRIGGER run_undo_steps_changed AFTER UPDATE OF run_id, name, compensable ON run_activities BEGIN
        DELETE FROM run_undo_steps WHERE run_id = OLD.run_id AND name = OLD.name;
        INSERT OR IGNORE INTO run_undo_steps (run_id, name) SELECT NEW.run_id, NEW.name WHERE NEW.compensable = 1;
      END`,
    ),
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        sql`INSERT OR IGNORE INTO run_undo_steps (run_id, name)
            SELECT a.run_id, a.name FROM runs r INDEXED BY runs_state CROSS JOIN run_activities a ON a.run_id = r.run_id
            WHERE r.state IN ('queued', 'running', 'waiting', 'waitingApproval', 'paused', 'failed', 'cancelled')
              AND r.rowid > ${after} AND r.rowid <= ${upTo} AND a.compensable = 1`.pipe(Effect.asVoid),
      ),
  }),
  {
    // A list of the newest runs of some states and kinds chooses them here alone: from `runs_state` it read every finished run
    // whole, 30 MB, to keep 25, and held the server for 5.7 s. The thread and the project are here because in the row
    // the project lies behind the run's input and snapshot, and a list may ask for the newest run of each thread.
    // migration-guard-allow: on 19,424 runs the index is 3.2 MB and its build takes 0.15 s warm (2026-12-25); from a cold disk the smaller one of 022 took 3.6 s, once
    id: '026-runs-listed',
    run: statements('CREATE INDEX runs_listed ON runs (state, kind, updated_at DESC, run_id, thread_id, project)'),
  },
  {
    // What people were told of a hold: 0 nothing, 1 the reason in its thread, 2 also that it waits for them.
    id: '027-run-held-shown',
    run: statements(
      'ALTER TABLE runs ADD COLUMN held_shown INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE runs ADD COLUMN held_why TEXT',
      'ALTER TABLE runs ADD COLUMN held_command TEXT',
      'ALTER TABLE runs ADD COLUMN held_project TEXT',
      'ALTER TABLE runs ADD COLUMN held_untrusted INTEGER NOT NULL DEFAULT 0',
    ),
  },
  {
    // When each daily pass last ended, and with which options: a restart then waits for the rest of the day.
    id: '029-run-passes',
    run: statements('CREATE TABLE run_passes (pass TEXT PRIMARY KEY, options TEXT NOT NULL, ended_at INTEGER NOT NULL) WITHOUT ROWID'),
  },
  {
    // Every plugin's repeated pass keeps its time in one table now (`repeatPass`), and this one held only the runs' own.
    // migration-guard-allow: it holds one row per pass, two at most
    id: '030-run-passes-gone',
    run: statements('DROP TABLE run_passes'),
  },
  {
    // migration-guard-allow: the partial index holds only hidden runs, nearly empty by construction
    id: '031-run-hidden',
    run: statements(
      'ALTER TABLE runs ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0',
      // A list leaves the hidden runs out through this index, not through a column of the wide one: giving
      // `runs_newest` a fourth column is a rebuild of a whole index, and it held the write lock for 1.3 s on 300 000 runs
      // of 3 GB, where these two steps hold it for 0.3 s.
      'CREATE INDEX runs_hidden ON runs (run_id) WHERE hidden = 1',
    ),
  },
  ...sharedValueMigrations,
]

const RunRow = Schema.Struct({
  run_id: Schema.String,
  kind: Schema.String,
  thread_id: Schema.NullOr(Schema.String),
  input: Schema.fromJsonString(Schema.Json),
  snapshot: Schema.String,
  state: RunState,
  pin_identity: Schema.String,
  pin_plugins: Schema.fromJsonString(Schema.Array(Schema.String)),
  epoch: Schema.Number,
  output: Schema.NullOr(Schema.fromJsonString(Schema.Json)),
  created_at: Schema.Number,
  updated_at: Schema.Number,
  /** When the run last reported a step it had not reported before; its start until then. */
  last_activity_at: Schema.Number,
  /** The process driving the run and until when; both null when no process drives it. */
  owner: Schema.NullOr(Schema.String),
  lease_until: Schema.NullOr(Schema.Number),
  parent_run_id: Schema.NullOr(Schema.String),
  compensation: Schema.NullOr(CompensationState),
  compensation_error: Schema.NullOr(Schema.String),
  timeout_millis: Schema.NullOr(Schema.Number),
  deadline_at: Schema.NullOr(Schema.Number),
  /** The project the run acts on; null for runs started before the column existed. */
  project: Schema.NullOr(Schema.String),
  /** Restart recoveries that redrove this run; `runs.get` shows it and the redrive cap is read against it. */
  redrives: Schema.Number,
  /** Set when a handover released the run at its step boundary: taking it over spends no redrive. */
  handed_over: Schema.Number,
  /** The run's committed activity count when a redrive was last counted: progress past it resets the streak. */
  redrive_point: Schema.Number,
  /** At most one queued or running run per key (`runs.start { exclusiveKey }`); null for most runs. */
  exclusive_key: Schema.NullOr(Schema.String),
  /**
   * The plugin ids whose contributions the run's drives ran (its kind's body, and every call its steps made). Null:
   * not recorded, so a removed plugin it pinned counts as one it depends on.
   */
  depends_on: Schema.NullOr(Schema.fromJsonString(Schema.Array(Schema.String))),
  /** Why the process that last came for the run left it alone, with the command that runs it; null once one drives it. */
  held_back: Schema.NullOr(Schema.String),
  /** Set while the hold is a check that failed: when it is made again. */
  held_again_at: Schema.NullOr(Schema.Number),
  /** The AI account the run's drive last said it runs on (`RunScope.runsOn`); null: it never said. */
  account: Schema.NullOr(Schema.String),
  /** How often it was checked again since it was held. */
  held_tries: Schema.Number,
  /** What people were told of the hold: 0 nothing, 1 the reason in its thread, 2 also that it waits for them. */
  held_shown: Schema.Number,
  /** The hold for a person: why the run waits, and the command that runs it with its project's settings. */
  held_why: Schema.NullOr(Schema.String),
  held_command: Schema.NullOr(Schema.String),
  /** The project whose settings hold it, and whether trusting that project is what is missing. */
  held_project: Schema.NullOr(Schema.String),
  held_untrusted: Schema.Number,
  hidden: Schema.Number,
})
export type RunRow = typeof RunRow.Type

/**
 * The columns a run's list summary reads: a list never decodes the pinned plugins, the output or the input, most of a
 * row's bytes, and decodes every row's lifecycle in the one pass over the list (a sync decode per row is a fiber each).
 */
const summaryFields = {
  run_id: RunRow.fields.run_id,
  kind: RunRow.fields.kind,
  thread_id: RunRow.fields.thread_id,
  snapshot: StoredView,
  created_at: RunRow.fields.created_at,
  updated_at: RunRow.fields.updated_at,
  last_activity_at: RunRow.fields.last_activity_at,
  parent_run_id: RunRow.fields.parent_run_id,
  compensation: RunRow.fields.compensation,
  compensation_error: RunRow.fields.compensation_error,
  timeout_millis: RunRow.fields.timeout_millis,
  held_back: RunRow.fields.held_back,
  held_shown: RunRow.fields.held_shown,
  held_why: RunRow.fields.held_why,
  held_command: RunRow.fields.held_command,
  held_project: RunRow.fields.held_project,
  held_untrusted: RunRow.fields.held_untrusted,
  hidden: RunRow.fields.hidden,
}

/**
 * What a summary shows of a run's input, read in SQL: a turn's agent and model, and the fleet worker it is bound to. Its
 * account is the one the run said it runs on; its input's only until it says, and for the runs older than the column.
 */
const inputFacts = {
  agent_id: `CASE WHEN json_type(input, '$.agent') = 'text' THEN json_extract(input, '$.agent') END`,
  agent_model: `CASE WHEN json_type(input, '$.model') = 'text' THEN json_extract(input, '$.model')
    WHEN json_type(input, '$.selectedModel') = 'text' THEN json_extract(input, '$.selectedModel') END`,
  agent_account: `CASE WHEN account IS NOT NULL THEN account WHEN json_type(input, '$.account') = 'text' THEN json_extract(input, '$.account')
    WHEN json_type(input, '$.sessionAccount') = 'text' THEN json_extract(input, '$.sessionAccount') END`,
  host: `CASE WHEN json_type(input, '$.execution.workerId') = 'text' THEN json_extract(input, '$.execution.workerId') END`,
  background_tasks: `CASE WHEN json_type(input, '$.tasks') = 'integer' THEN json_extract(input, '$.tasks') END`,
}

const RunSummaryRow = Schema.Struct({
  ...summaryFields,
  agent_id: Schema.NullOr(Schema.String),
  agent_model: Schema.NullOr(Schema.String),
  agent_account: Schema.NullOr(Schema.String),
  host: Schema.NullOr(Schema.String),
  background_tasks: Schema.NullOr(Schema.Number),
})
export type RunSummaryRow = typeof RunSummaryRow.Type

interface RunFilter {
  readonly states?: ReadonlyArray<string> | undefined
  readonly compensations?: ReadonlyArray<string> | undefined
  readonly kind?: string | undefined
  readonly kinds?: ReadonlyArray<string> | undefined
  readonly threadId?: string | undefined
  readonly threadIds?: ReadonlyArray<string> | undefined
  /** Only runs that recorded this project. */
  readonly project?: string | undefined
  readonly runIds?: ReadonlyArray<string> | undefined
  /** Recovery's project window: this project's runs plus the legacy ids it adopted; absent sees every run. */
  readonly scope?: ProjectScope | undefined
  /** At most this many of each thread's most recently updated runs of the ones kept; runs with no thread are left out. */
  readonly perThread?: number | undefined
  readonly withoutHidden?: boolean | undefined
  readonly limit: number
}

/**
 * Which runs one recovery pass may touch when the runtime belongs to `project`: its own runs, plus the runs from
 * before `runs.project` was recorded whose thread this project adopted (`inherited`). Unscoped (`undefined`), a pass
 * sees every run, which is what a runtime without a project does.
 */
export interface ProjectScope {
  readonly project: string
  readonly inherited: ReadonlyArray<string>
}

/** `skip` carries a `runs.skip` value for one activity; the body consumes it there, never at a boundary. */
const SignalKind = Schema.Literals(['approve', 'reject', 'cancel', 'pause', 'wake', 'skip'])
export type SignalKind = typeof SignalKind.Type
/** `reason` is absent when a rejection did not give one; approve, cancel and pause always set one. */
/** `data` is what a `wake` signal carries to the waiting body (the event payload); other kinds have none. */
const SignalPayload = Schema.Struct({
  key: Schema.NullOr(Schema.String),
  by: Schema.String,
  /** What `by` is, for a cancel or pause: who stopped the run (`StoppedBy.as`). */
  as: Schema.optionalKey(StoppedBy.fields.as),
  /** The surface that caller came in through, for a cancel or pause (`StoppedBy.via`). */
  via: Schema.optionalKey(StoppedBy.fields.via),
  /** The thread that caller acted in, for a cancel or pause (`StoppedBy.thread`). */
  thread: Schema.optionalKey(StoppedBy.fields.thread),
  reason: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Json),
  /** An event a person delivered themselves (`WaitOutcome`). */
  person: Schema.optionalKey(Schema.Literal(true)),
  /** An approve that reaches past its call (`runs.approve { remember }`). */
  remember: Schema.optionalKey(ApprovalRemember),
})
const SignalRow = Schema.Struct({ signal_id: Schema.String, kind: SignalKind, payload: Schema.fromJsonString(SignalPayload) })
const SignalHistoryRow = Schema.Struct({ ...SignalRow.fields, received_at: Schema.Number, consumed_at: Schema.NullOr(Schema.Number) })
export type SignalHistoryRow = typeof SignalHistoryRow.Type
const decodeSignalHistory = Schema.decodeUnknownEffect(Schema.Array(SignalHistoryRow))
export type SignalRow = typeof SignalRow.Type
const EventRow = Schema.Struct({
  seq: Schema.Number,
  run_id: Schema.String,
  at: Schema.Number,
  body: Schema.fromJsonString(RunEventBody),
  hidden: Schema.optionalKey(Schema.Number),
})
export type EventRow = typeof EventRow.Type

const decodeStoredRuns = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ ...RunRow.fields, shared_pin: Schema.NullOr(RunRow.fields.pin_plugins) })))
/** The rows of a `runColumns` read. A row holds its own plugin list only when an earlier build wrote it. */
const decodeRuns = (rows: unknown) =>
  Effect.map(decodeStoredRuns(rows), stored =>
    stored.map(({ shared_pin, ...row }): RunRow => (row.pin_plugins.length > 0 || shared_pin === null ? row : { ...row, pin_plugins: shared_pin })),
  )
const decodeKindCounts = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ kind: Schema.String, runs: Schema.Int })))
const ChangedRunRow = Schema.Struct({
  runId: Schema.String,
  kind: Schema.String,
  state: RunState,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})
const decodeChangedRuns = Schema.decodeUnknownEffect(Schema.Array(ChangedRunRow))
const decodeRunSummaries = Schema.decodeUnknownEffect(Schema.Array(RunSummaryRow))
const decodeActivities = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Schema.String, result: Schema.String, committed_at: Schema.Number })))
const decodeSignals = Schema.decodeUnknownEffect(Schema.Array(SignalRow))
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(EventRow))
const decodeEpoch = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ epoch: Schema.Number })))
const EventKeyRow = Schema.Struct({ seq: Schema.Number, at: Schema.Number, key: Schema.NullOr(Schema.String) })
const decodeEventKeys = Schema.decodeUnknownEffect(Schema.Array(EventKeyRow))
const decodeMoved = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread_id: Schema.String, kind: Schema.String })))
const decodePicked = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ at: Schema.Number })))
const decodeTimed = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ at: Schema.Number, updated_at: Schema.Number })))
const decodeGone = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ at: Schema.Number })))
const decodeClaim = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ epoch: Schema.Number, held_shown: Schema.Number })))
const decodeRedrives = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ redrives: Schema.Number })))
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json))
const encodeBody = Schema.encodeEffect(Schema.fromJsonString(RunEventBody))
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(SignalPayload))
const WaitRow = Schema.Struct({
  run_id: Schema.String,
  key: Schema.String,
  kind: Schema.String,
  due_at: Schema.NullOr(Schema.Number),
  event: Schema.NullOr(Schema.String),
})
type WaitRow = typeof WaitRow.Type
const decodeWaits = Schema.decodeUnknownEffect(Schema.Array(WaitRow))

const LatchedRow = Schema.Struct({ by: Schema.String, data: Schema.NullOr(Schema.fromJsonString(Schema.Json)) })
const decodeLatched = Schema.decodeUnknownEffect(Schema.Array(LatchedRow))
const WaitHistoryRow = Schema.Struct({ ...WaitRow.fields, created_at: Schema.Number, settled_at: Schema.NullOr(Schema.Number) })
export type WaitHistoryRow = typeof WaitHistoryRow.Type
const decodeWaitHistory = Schema.decodeUnknownEffect(Schema.Array(WaitHistoryRow))
const decodeCount = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.Number })))
const decodeSize = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ runs: Schema.Number, settled: Schema.Number })))
const decodeRecords = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String, at: Schema.Number, data: Schema.fromJsonString(Schema.Json) })),
)
/** How soon a check that failed is made again, and the longest wait between two of them. */
const heldAgainMillis = { first: 1_000, most: 5 * 60_000 }
/** After this many failed checks (about half a minute) a held run counts as waiting for a person, while it is still checked. */
const heldTriesBeforePerson = 5
const unsettledStates = ['queued', 'running', 'waiting', 'waitingApproval', 'paused']
const decodeDue = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ due: Schema.NullOr(Schema.Number) })))
const HungCallRow = Schema.Struct({ run_id: Schema.String, key: Schema.String, label: Schema.NullOr(Schema.String) })
const decodeHungCalls = Schema.decodeUnknownEffect(Schema.Array(HungCallRow))
const decodeRunIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String })))
const TakerPin = Schema.fromJsonString(Schema.Struct({ identity: Schema.String, plugins: Schema.Array(Schema.String) }))
const encodeTakerPin = Schema.encodeEffect(TakerPin)
const decodeTakers = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ pid: Schema.Number, settings: Schema.NullOr(Schema.String), pin: Schema.NullOr(TakerPin) })),
)
const decodeWritten = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ written: Schema.Int })))
const decodeLine = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String, goes_first: Schema.Number })))
const LegacyRunRow = Schema.Struct({ run_id: Schema.String, thread_id: Schema.NullOr(Schema.String), state: RunState })
const decodeLegacyRuns = Schema.decodeUnknownEffect(Schema.Array(LegacyRunRow))
const decodeDeadlines = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String, timeout_millis: Schema.NullOr(Schema.Number) })))

export interface NewRun {
  readonly runId: string
  readonly kind: string
  readonly threadId: string | null
  readonly input: typeof Schema.Json.Type
  readonly snapshot: string
  readonly pin: PinRef
  readonly parentRunId?: string | undefined
  /** The project the run acts on, from the caller's project scope; null when it had none. */
  readonly project?: string | null | undefined
  /** Defaults to the run kind's timeout; `runs.start { timeoutMillis }` wins over it. */
  readonly timeoutMillis?: number | undefined
  /** At most one live run per key; the insert is ignored while another holds it. */
  readonly exclusiveKey?: string | undefined
  /** The plugin ids the run depends on from the start (its kind's body); null or absent when unknown. */
  readonly dependsOn?: ReadonlyArray<string> | null | undefined
  /** Written down for the server of this home to drive: its first drive spends no redrive. */
  readonly handedOver?: boolean | undefined
  readonly hidden?: boolean | undefined
}

export interface Snapshot {
  readonly runId: string
  readonly epoch: number
  readonly snapshot: string
  readonly event: Extract<RunEventBody, { readonly _tag: 'Lifecycle' }>
  readonly output?: typeof Schema.Json.Type | undefined
}

/** The runs a timer looks after: every run of the home, or only those a command beside a live server created. */
type Among = ReadonlyArray<string> | undefined

/** The end states that few runs reach: a list of them alone finds its runs by their state. */
const fewEnds = RunStates.terminal.filter(state => state !== 'completed')

/** A list of nothing but the newest run of each named thread: of one kind, of some or of any, whatever its state or only of those that failed or were cancelled. */
type NewestFilter = RunFilter & { readonly threadIds: ReadonlyArray<string> }

const asksNewest = (filter: RunFilter): filter is NewestFilter =>
  filter.threadIds !== undefined &&
  filter.perThread === 1 &&
  (filter.kinds === undefined || filter.kind === undefined) &&
  filter.threadId === undefined &&
  (filter.states === undefined || filter.states.every(state => fewEnds.some(each => each === state))) &&
  filter.compensations === undefined &&
  filter.project === undefined &&
  filter.runIds === undefined &&
  filter.scope === undefined

/** A list over every run of the home, narrowed by state, kind or project at most. */
const namesNoRun = (filter: RunFilter): boolean =>
  filter.threadId === undefined &&
  filter.threadIds === undefined &&
  filter.compensations === undefined &&
  filter.runIds === undefined &&
  filter.scope === undefined

/** The kinds a list keeps (`null`: any); `kind` and `kinds` both given keep what is in both. */
const kindsOf = (filter: RunFilter): ReadonlyArray<string> | null => {
  if (filter.kind === undefined) return filter.kinds === undefined ? null : [...new Set(filter.kinds)]

  return filter.kinds === undefined || filter.kinds.includes(filter.kind) ? [filter.kind] : []
}

/** The threads a list names and narrows by nothing but kind, state and runs per thread; `null` for every other list. */
const threadsNamed = (filter: RunFilter): ReadonlyArray<string> | null => {
  if (filter.compensations !== undefined || filter.project !== undefined || filter.runIds !== undefined || filter.scope !== undefined) return null
  if (filter.threadId === undefined) return filter.threadIds === undefined ? null : [...new Set(filter.threadIds)]

  return filter.threadIds === undefined || filter.threadIds.includes(filter.threadId) ? [filter.threadId] : []
}

const newestFirst = (left: RunSummaryRow, right: RunSummaryRow) => right.updated_at - left.updated_at || (left.run_id < right.run_id ? -1 : 1)

/** How long after its `updated_at` was taken a write may still become visible: it waits for the database's write lock, or came while a list was read in pieces. */
const commitSlackMillis = 60_000

/** The threads whose newest run stays in memory, per list asked for: past that, they are all read again. */
const keptThreads = 5_000

/** The different lists of kinds and states whose newest runs stay in memory: past that, the one asked for first goes. */
const keptLists = 16

/**
 * How many threads, and how many whole runs, one statement of a list of newest runs reads before others get their turn.
 * A run lies behind its input and its snapshot, up to 4 ms each on a busy disk: 650 of them in one statement held the
 * server for 835 ms (2026-12-25).
 */
const threadsAtOnce = 40
const runsAtOnce = 8

const allStates = [...unsettledStates, ...RunStates.terminal]

const isTerminal = (state: string): boolean => RunStates.terminal.some(each => each === state)

/** What the journal remembers of one run's events: where each key is, and the last event read. */
interface EventKeys {
  last: typeof EventKeyRow.Type | null
  /** How many progress reports the run has, and when the newest was written. */
  reports: number
  reportedAt: number | null
  /** When the newest event was written, by its time and not its number: a later event may carry an older time. */
  latestAt: number | null
  /** The `started` reports of each call with no `succeeded` or `failed` report after them. */
  readonly open: Map<string, Array<number>>
  readonly seqs: Map<string, Array<number>>
}

/**
 * The durable journal on the `SqlClient` in context: runs (lifecycle snapshot, pin, claim epoch), committed activities,
 * signals and an append-only event log. Every write that belongs to a drive is fenced on the claim epoch
 * (`… WHERE epoch = ? RETURNING`; no row → `StaleEpoch`), so a driver superseded by a newer claim cannot commit.
 */
export const makeJournal = Effect.fn('journal make')(function* (listeners: {
  /** After an event is written: watchers read on. */
  readonly onEvent: Effect.Effect<void>
  /** After a signal is recorded: the live drives look whether it is theirs. */
  readonly onSignal: Effect.Effect<void>
}) {
  const sql = yield* SqlClient.SqlClient
  const now = Clock.currentTimeMillis

  const summaryColumns = sql.literal(
    [...Object.keys(summaryFields), ...Object.entries(inputFacts).map(([column, expression]) => `${expression} AS ${column}`)].join(', '),
  )
  /** A whole run row, for `decodeRuns`; the statement names the table `runs`. */
  const runColumns = sql.literal(`*, ${sharedPin} AS shared_pin`)
  /** Before the row that names it: a run's plugin list is written once per plugin set, never deleted. */
  const keepPin = (pin: PinRef) => sql`INSERT OR IGNORE INTO run_pins (identity, plugins) VALUES (${pin.identity}, ${JSON.stringify(pin.plugins)})`
  /** What the row itself keeps of it: nothing, or all of it while lists are stored per run. */
  const pinToStore = (pin: PinRef) => sql`CASE WHEN ${sql.literal(listsStoredOnce)} THEN '[]' ELSE ${JSON.stringify(pin.plugins)} END`
  /** Narrows a timer's query on `runs r` to those runs. */
  const amongRuns = (among: Among) => (among === undefined ? sql`1 = 1` : sql`r.run_id IN (SELECT value FROM json_each(${JSON.stringify(among)}))`)
  /**
   * The newest runs of the home for a mix of states, kinds and a project, chosen from the indexes: only the runs listed are
   * read whole. No index has the newest run of several states first, so each state (of each kind) gives its own newest
   * `limit`, and the newest of those are kept. `RANK` keeps runs of one instant together; the list then orders them by id.
   */
  const newestOfHome = (filter: RunFilter) => {
    const states = [...new Set(filter.states ?? allStates)]
    const kinds = kindsOf(filter) ?? undefined
    const ofProject = filter.project === undefined ? [] : [sql`project = ${filter.project}`]
    // Hidden runs are a handful, and the indexes that choose a page carry no `hidden`: a list leaves them out through the
    // partial index of the hidden ones, so the walk stays on a covering index instead of reading a run's big row.
    // Two texts rather than one of a parameter: the query around them already joins `runs` twice, so it says which.
    const notHidden = sql`rowid NOT IN (SELECT rowid FROM runs INDEXED BY runs_hidden WHERE hidden = 1)`
    const notHiddenP = sql`p.rowid NOT IN (SELECT rowid FROM runs INDEXED BY runs_hidden WHERE hidden = 1)`
    const hiddenAway = (avoids: typeof notHidden) => (filter.withoutHidden === true ? [avoids] : [])
    if (filter.perThread !== undefined)
      return sql`SELECT rowid FROM (SELECT rowid, run_id, updated_at, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY updated_at DESC, run_id) AS place
          FROM runs INDEXED BY runs_listed WHERE ${sql.and([sql.in('state', states), ...(kinds === undefined ? [] : [sql.in('kind', kinds)]), ...ofProject, ...hiddenAway(notHidden), sql`thread_id IS NOT NULL`])})
        WHERE place <= ${filter.perThread} ORDER BY updated_at DESC, run_id LIMIT ${filter.limit}`
    const index = sql.literal(kinds !== undefined ? 'runs_listed' : filter.project !== undefined ? 'runs_project' : 'runs_state')
    const each = (avoids: typeof notHidden) =>
      sql.and([sql`state = s.value`, ...(kinds === undefined ? [] : [sql`kind = k.value`]), ...ofProject, ...hiddenAway(avoids)])
    return sql`SELECT rowid FROM (SELECT p.rowid, RANK() OVER (ORDER BY p.updated_at DESC) AS place
        FROM json_each(${JSON.stringify(states)}) AS s CROSS JOIN json_each(${JSON.stringify(kinds ?? [''])}) AS k CROSS JOIN runs AS p INDEXED BY ${index}
        WHERE ${each(notHiddenP)} AND p.updated_at >= COALESCE((SELECT updated_at FROM runs INDEXED BY ${index} WHERE ${each(notHidden)} ORDER BY updated_at DESC LIMIT 1 OFFSET ${filter.limit - 1}), 0))
      WHERE place <= ${filter.limit}`
  }
  const selectRuns = (columns: ReturnType<typeof sql.literal>, filter: RunFilter) => {
    const narrowed = filter.states ?? filter.kind ?? filter.kinds ?? filter.project ?? filter.perThread
    if (namesNoRun(filter) && narrowed !== undefined)
      // whole-table-read: it picks at most `limit` runs out of the newest few of each state and kind — the walk is over
      // covering indexes and the limit stops it — and the handful of hidden runs is left out through the partial index.
      return sql`SELECT ${columns} FROM runs WHERE rowid IN (${newestOfHome(filter)}) ORDER BY +updated_at DESC, run_id LIMIT ${filter.limit}`
    // Named threads each seek their own newest runs on the thread index.
    // Nearly every run ends `completed`, so a list that leaves those out starts from the few others instead.
    const few = filter.perThread !== undefined && filter.states !== undefined && !filter.states.includes('completed')
    const seeks = !few && filter.perThread !== undefined && (filter.threadId !== undefined || filter.threadIds !== undefined)
    const threads = filter.threadId === undefined ? (filter.threadIds ?? []) : [filter.threadId]
    // A thread's open runs are found among the open runs of the home (a few dozen), never among all the runs the thread
    // kept: `state` lies behind two large columns, so each of those costs a walk through both. The `+` keeps the thread off its index.
    const threadColumn = sql.literal(
      few || (filter.states !== undefined && filter.states.every(state => unsettledStates.includes(state))) ? '+thread_id' : 'thread_id',
    )
    // Nearly no run has a saga: without the name SQLite walks every run of the project, or all of them by age, to find none.
    const source = sql.literal(filter.compensations === undefined ? 'runs' : 'runs INDEXED BY runs_compensation')
    const ofKind = [...(filter.kind === undefined ? [] : [sql`kind = ${filter.kind}`]), ...(filter.kinds === undefined ? [] : [sql.in('kind', filter.kinds)])]
    const where = sql.and([
      ...(filter.withoutHidden === true ? [sql`runs.hidden = 0`] : []),
      ...(filter.states === undefined ? [] : [sql.in('state', filter.states)]),
      ...(filter.compensations === undefined ? [] : [sql.in('compensation', filter.compensations)]),
      ...ofKind,
      ...(seeks || filter.threadId === undefined ? [] : [sql`${threadColumn} = ${filter.threadId}`]),
      ...(filter.threadIds === undefined || (seeks && filter.threadId === undefined) ? [] : [sql`${threadColumn} IN ${sql.in(filter.threadIds)}`]),
      ...(filter.project === undefined ? [] : [sql`project = ${filter.project}`]),
      ...(filter.runIds === undefined ? [] : [sql.in('run_id', filter.runIds)]),
      ...(filter.scope === undefined ? [] : [inScope(filter.scope)]),
      ...(filter.perThread === undefined ? [] : [seeks ? sql`thread_id = named.value` : sql`thread_id IS NOT NULL`]),
    ])
    if (seeks)
      return sql`SELECT ${columns} FROM runs WHERE run_id IN (SELECT picked.run_id FROM json_each(${JSON.stringify(threads)}) AS named CROSS JOIN runs AS picked
          WHERE picked.run_id IN (SELECT run_id FROM runs WHERE ${where} ORDER BY updated_at DESC, run_id LIMIT ${filter.perThread}))
          ORDER BY updated_at DESC, run_id LIMIT ${filter.limit}`
    return filter.perThread !== undefined
      ? sql`SELECT ${columns} FROM runs WHERE run_id IN (SELECT run_id FROM (SELECT run_id, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY updated_at DESC, run_id) AS thread_rank FROM runs WHERE ${where})
          WHERE thread_rank <= ${filter.perThread}) ORDER BY updated_at DESC, run_id LIMIT ${filter.limit}`
      : sql`SELECT ${columns} FROM ${source} WHERE ${where} ORDER BY updated_at DESC, run_id LIMIT ${filter.limit}`
  }
  const query =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, JournalError, R> =>
      Effect.mapError(effect, cause => new JournalError({ operation, message: String(cause) }))

  /** `project = ?`, plus the legacy run ids this project adopted; nothing at all when unscoped (every run). */
  const inScope = (scope: ProjectScope | undefined) =>
    scope === undefined
      ? sql`1 = 1`
      : scope.inherited.length === 0
        ? sql`project = ${scope.project}`
        : sql.or([sql`project = ${scope.project}`, sql.in('run_id', [...scope.inherited])])

  /**
   * The runs with a step that declared how to undo it. For recovery only: the runs that had completed before the table was
   * filled are missing here, and a failed parent still undoes a completed child (`compensableCount` reads the steps).
   */
  const declaredUndo = sql`SELECT DISTINCT run_id AS declared FROM run_undo_steps`

  const stale = (runId: string, epoch: number) =>
    new StaleEpoch({
      runId,
      epoch,
      message: `run ${runId} was claimed by a newer driver; read it with \`notre runs show ${runId}\` and resume it if it is not running`,
    })

  /**
   * The turns in line for a run slot at `at`, on every server: marked by a server that is still there, not ended, and
   * driven by nobody. A mark whose run got its slot a moment ago is out, so that turn is not counted twice.
   * `CROSS JOIN` starts from the line, a few rows at most: SQLite otherwise starts from `runs` and reads all of it.
   */
  const standing = (at: number) => sql`run_line l CROSS JOIN runs r ON r.run_id = l.run_id WHERE l.until > ${at} AND r.state NOT IN ('completed', 'cancelled')
      AND (r.owner IS NULL OR r.lease_until IS NULL OR r.lease_until <= ${at})`

  /**
   * The turns that hold a slot at `at`: every run of `kinds` a server drives, whatever its build, and a `running` one whose
   * server just stopped (`strandedMillis`) and that recovery is about to resume.
   * `UNION ALL`, and the second part leaves out what the first counts: for a `UNION`, SQLite 3.54 sorts both parts by run
   * and walks the whole table in that order.
   */
  const atWork = (at: number, options: { readonly kinds: ReadonlyArray<string>; readonly strandedMillis: number }) => sql`(
      SELECT run_id FROM runs WHERE owner IS NOT NULL AND lease_until > ${at} AND ${sql.in('kind', options.kinds)}
      UNION ALL
      SELECT run_id FROM runs WHERE state = 'running' AND ${sql.in('kind', options.kinds)}
        AND MAX(COALESCE(lease_until, 0), updated_at, last_activity_at) > ${at - options.strandedMillis}
        AND NOT (owner IS NOT NULL AND COALESCE(lease_until, 0) > ${at}))`

  /** A fenced write that returned no row hit a superseded epoch. */
  const fenced = (runId: string, epoch: number) => (rows: ReadonlyArray<unknown>) => (rows.length === 0 ? Effect.fail(stale(runId, epoch)) : Effect.void)

  const insertEvent = (runId: string, at: number, body: RunEventBody) =>
    Effect.flatMap(encodeBody(body), text => sql`INSERT INTO run_events (run_id, at, body) VALUES (${runId}, ${at}, ${text})`)

  /** One transaction, then a wake-up for watchers once it is visible. Only a fencing failure keeps its type. */
  const atomically = <A, E>(operation: string, effect: Effect.Effect<A, E | StaleEpoch>) =>
    transaction(effect).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(cause => (cause instanceof StaleEpoch ? cause : new JournalError({ operation, message: String(cause) }))),
      Effect.tap(() => listeners.onEvent),
    )

  /** The runs whose event keys stay in memory, the last asked last. */
  const keptRuns = 64
  const eventKeys = new Map<string, EventKeys>()

  /**
   * Where the run's progress reports and activity starts are, by key. Every tool call asks, and reading all the run's
   * events for each made a long turn pay more for every next call: only the events since the last ask are read, whoever
   * wrote them. The last one read is read again: a rollback gives its number to another event, and then all are read.
   */
  const keysOf = (runId: string): Effect.Effect<EventKeys, unknown> =>
    Effect.gen(function* () {
      const known = eventKeys.get(runId) ?? {
        last: null,
        reports: 0,
        reportedAt: null,
        latestAt: null,
        open: new Map<string, Array<number>>(),
        seqs: new Map<string, Array<number>>(),
      }
      const last = known.last
      const rows = yield* decodeEventKeys(
        yield* sql`SELECT seq, at, CASE json_extract(body, '$._tag')
            WHEN 'Progress' THEN 'progress:' || json_extract(body, '$.phase') || ':' || json_extract(body, '$.key')
            WHEN 'Activity' THEN CASE json_extract(body, '$.status')
              WHEN 'started' THEN CASE json_extract(body, '$.repeatable') WHEN 1 THEN 'start-repeatable:' ELSE 'start:' END || json_extract(body, '$.idempotencyKey')
              WHEN 'failed' THEN 'failed:' || json_extract(body, '$.idempotencyKey') END
          END AS key FROM run_events WHERE run_id = ${runId} AND seq >= ${last?.seq ?? 0} ORDER BY seq`,
      )
      if (last !== null && (rows[0]?.seq !== last.seq || rows[0].at !== last.at || rows[0].key !== last.key)) {
        eventKeys.delete(runId)
        return yield* keysOf(runId)
      }
      for (const row of rows) {
        // Two calls of one run read side by side: the first to answer has already added these.
        if (known.last !== null && row.seq <= known.last.seq) continue
        known.last = row
        known.latestAt = Math.max(known.latestAt ?? row.at, row.at)
        if (row.key === null) continue
        const [, phase, call] = /^progress:([a-z]+):(.*)$/su.exec(row.key) ?? []
        if (phase !== undefined && call !== undefined) {
          known.reports += 1
          known.reportedAt = Math.max(known.reportedAt ?? row.at, row.at)
          if (phase === 'started') known.open.set(call, [...(known.open.get(call) ?? []), row.seq])
          else known.open.delete(call)
        }
        const seqs = known.seqs.get(row.key)
        if (seqs === undefined) known.seqs.set(row.key, [row.seq])
        else seqs.push(row.seq)
      }
      eventKeys.delete(runId)
      eventKeys.set(runId, known)
      for (const oldest of eventKeys.keys()) {
        if (eventKeys.size <= keptRuns) break
        eventKeys.delete(oldest)
      }

      return known
    })

  /** Each asked thread's newest run (`null`: it has none), by the kinds and states asked for, and when that was last brought up to date. */
  const newestRuns = new Map<string, { readonly kinds: ReadonlyArray<string> | null; readonly runs: Map<string, RunSummaryRow | null> }>()
  let newestReadAt: number | null = null

  /** Forgets the newest runs of the threads whose runs were written since the last ask, whoever wrote them. */
  const forgetMovedThreads = Effect.gen(function* () {
    const at = yield* now
    // The clock went back: a run written now can look older than the last ask.
    if (newestReadAt !== null && at < newestReadAt) newestRuns.clear()
    const since = newestRuns.size === 0 ? null : newestReadAt
    if (since !== null) {
      const moved = yield* decodeMoved(
        // By time: left to choose, SQLite walks the whole index of threads and kinds, which spares it the sort.
        yield* sql`SELECT DISTINCT thread_id, kind FROM runs INDEXED BY runs_newest WHERE updated_at >= ${since - commitSlackMillis} AND thread_id IS NOT NULL`,
      )
      for (const run of moved) for (const { kinds, runs } of newestRuns.values()) if (kinds === null || kinds.includes(run.kind)) runs.delete(run.thread_id)
    }
    newestReadAt = at
  })

  /** Gives the server's other work its turn between two statements of one list. */
  const inPieces = <A, B, E, R>(items: ReadonlyArray<A>, size: number, read: (piece: ReadonlyArray<A>) => Effect.Effect<ReadonlyArray<B>, E, R>) =>
    Effect.forEach(Array.chunksOf(items, size), (piece, index) => (index === 0 ? read(piece) : Effect.andThen(Effect.yieldNow, read(piece)))).pipe(
      Effect.map(found => found.flat()),
    )

  /** The summaries of picked runs, a few at a time. A run may have moved on since it was picked: then it has none of the asked states any more. */
  const readPicked = (filter: RunFilter, picked: ReadonlyArray<{ readonly at: number }>) =>
    Effect.map(
      inPieces(picked, runsAtOnce, runs =>
        Effect.flatMap(
          sql`SELECT ${summaryColumns} FROM runs WHERE ${sql.in(
            'rowid',
            runs.map(run => run.at),
          )}`,
          decodeRunSummaries,
        ),
      ),
      rows => rows.filter(row => filter.states === undefined || filter.states.includes(row.snapshot.value)),
    )

  /** Runs `r` in one of the states, by the index of states. Nearly every run ends `completed`: a list with those leaves out the few others. */
  const ofStates = (states: RunFilter['states']) => {
    if (states === undefined) return []
    if (!states.includes('completed')) return [sql`r.rowid IN (SELECT rowid FROM runs INDEXED BY runs_state WHERE ${sql.in('state', states)})`]
    const others = allStates.filter(state => !states.includes(state))

    return others.length === 0 ? [] : [sql`r.rowid NOT IN (SELECT rowid FROM runs INDEXED BY runs_state WHERE ${sql.in('state', others)})`]
  }

  /**
   * The `each` newest runs of every named thread, chosen from the indexes alone. `RANK` keeps the runs written at one instant
   * together: which of them comes first is known by their ids, once they are read.
   */
  const pickOfThreads = (filter: RunFilter, named: ReadonlyArray<string>, each: number) => {
    const kinds = kindsOf(filter)
    const index = sql.literal(kinds === null ? 'runs_thread' : 'runs_thread_kind')
    const where = sql.and([sql`r.thread_id = named.value`, ...(kinds === null ? [] : [sql.in('r.kind', kinds)]), ...ofStates(filter.states)])

    // The time of the last run it can keep comes first: of a thread's thousands of runs only the newest are ranked.
    return inPieces(named, threadsAtOnce, threads =>
      Effect.flatMap(
        sql`SELECT at, updated_at FROM (SELECT r.rowid AS at, r.updated_at AS updated_at, RANK() OVER (PARTITION BY r.thread_id ORDER BY r.updated_at DESC) AS near
            FROM json_each(${JSON.stringify(threads)}) AS named CROSS JOIN runs AS r INDEXED BY ${index} WHERE ${where}
              AND r.updated_at >= COALESCE((SELECT r.updated_at FROM runs AS r INDEXED BY ${index} WHERE ${where} ORDER BY r.updated_at DESC LIMIT 1 OFFSET ${each - 1}), 0)) WHERE near <= ${each}`,
        decodeTimed,
      ),
    )
  }

  /** A list of named threads. */
  const listOfThreads = (filter: RunFilter, threads: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const picked = yield* pickOfThreads(filter, threads, Math.min(filter.perThread ?? filter.limit, filter.limit))
      // Of many threads only the newest runs are listed: no run older than the last of those is read.
      const oldest = picked.map(run => run.updated_at).sort((left, right) => right - left)[filter.limit - 1] ?? 0
      const rows = yield* readPicked(
        filter,
        picked.filter(run => run.updated_at >= oldest),
      )
      const taken = new Map<string | null, number>()

      return rows
        .sort(newestFirst)
        .filter(row => {
          const place = (taken.get(row.thread_id) ?? 0) + 1
          taken.set(row.thread_id, place)
          return filter.perThread === undefined || place <= filter.perThread
        })
        .slice(0, filter.limit)
    })

  /**
   * A list's summaries. One that may hold more than a few runs is chosen from the indexes first and then read in pieces:
   * one thread's 1,000 runs in one statement held the server for 440 ms (2026-12-25).
   */
  const summariesOf = (filter: RunFilter) => {
    const threads = threadsNamed(filter)
    // Open runs are few, and found among the open runs of the home.
    const open = filter.states !== undefined && filter.states.every(state => unsettledStates.includes(state))
    if (threads !== null && !open && filter.limit > runsAtOnce) return listOfThreads(filter, threads)
    if (namesNoRun(filter) && filter.limit > runsAtOnce) {
      const narrowed = filter.states ?? filter.kind ?? filter.kinds ?? filter.project ?? filter.perThread
      const newestPage = (withoutHidden: boolean) =>
        withoutHidden
          ? // whole-table-read: it stops after the asked number of entries, the newest first, and reads the index only;
            // the hidden runs are left out through the partial index instead of a column `runs_newest` would carry.
            sql`SELECT rowid AS at FROM runs INDEXED BY runs_newest WHERE rowid NOT IN (SELECT rowid FROM runs INDEXED BY runs_hidden WHERE hidden = 1) ORDER BY updated_at DESC, run_id LIMIT ${filter.limit}`
          : // whole-table-read: it stops after the asked number of entries, the newest first, and reads the index only.
            sql`SELECT rowid AS at FROM runs INDEXED BY runs_newest ORDER BY updated_at DESC, run_id LIMIT ${filter.limit}`
      const chosen =
        narrowed === undefined
          ? newestPage(filter.withoutHidden === true)
          : // whole-table-read: the same page as above, chosen from the newest of each state and kind instead of the index
            // order, and bounded by the same limit.
            sql`SELECT rowid AS at FROM (${newestOfHome(filter)})`

      return Effect.flatMap(chosen, decodePicked).pipe(
        Effect.flatMap(picked => readPicked(filter, picked)),
        Effect.map(rows => rows.sort(newestFirst).slice(0, filter.limit)),
      )
    }
    if (filter.runIds !== undefined && filter.perThread === undefined && filter.runIds.length > runsAtOnce)
      return Effect.map(
        inPieces([...new Set(filter.runIds)], runsAtOnce, runIds => Effect.flatMap(selectRuns(summaryColumns, { ...filter, runIds }), decodeRunSummaries)),
        rows => rows.sort(newestFirst).slice(0, filter.limit),
      )

    return Effect.flatMap(selectRuns(summaryColumns, filter), decodeRunSummaries)
  }

  /**
   * The newest run of each named thread. The thread list's counts ask for every thread on each change of any run, and each
   * report to a coordinator asks for the last failed turn and the last turn of every child it ever had: reading them all
   * took most of either. A remembered run is read again only when its thread's runs were written, when it can still move,
   * or when its row is no longer the one remembered (deleted, or rolled back).
   */
  const newestOf = (filter: NewestFilter) =>
    Effect.gen(function* () {
      yield* forgetMovedThreads
      const kinds = filter.kinds?.toSorted() ?? (filter.kind === undefined ? null : [filter.kind])
      const list = JSON.stringify([kinds, filter.states?.toSorted() ?? null])
      let known = newestRuns.get(list)?.runs
      if (known === undefined || known.size > keptThreads) {
        known = new Map<string, RunSummaryRow | null>()
        newestRuns.set(list, { kinds, runs: known })
        for (const oldest of newestRuns.keys()) {
          if (newestRuns.size <= keptLists) break
          newestRuns.delete(oldest)
        }
      }
      const answer = new Map<string, RunSummaryRow | null>()
      for (const thread of filter.threadIds) {
        const run = known.get(thread)
        if (run !== undefined && (run === null || isTerminal(run.snapshot.value))) answer.set(thread, run)
      }
      const remembered = [...answer.values()].filter(run => run !== null)
      const gone = yield* decodeGone(
        yield* sql`SELECT kept.key AS at FROM json_each(${JSON.stringify(remembered.map(run => [run.updated_at, run.run_id]))}) AS kept WHERE NOT EXISTS (
            SELECT 1 FROM runs INDEXED BY runs_newest WHERE updated_at = json_extract(kept.value, '$[0]') AND run_id = json_extract(kept.value, '$[1]'))`,
      )
      for (const { at } of gone) answer.delete(remembered[at]?.thread_id ?? '')

      const unread = [...new Set(filter.threadIds)].filter(thread => !answer.has(thread))
      if (unread.length > 0) {
        const missing = { ...filter, threadIds: unread, limit: unread.length }
        // For a few threads, one kind or any is one step down an index each; more kinds or a state are not.
        const direct = filter.kinds === undefined && filter.states === undefined && unread.length <= runsAtOnce
        const rows = yield* direct
          ? Effect.flatMap(selectRuns(summaryColumns, missing), decodeRunSummaries)
          : Effect.flatMap(pickOfThreads(missing, unread, 1), picked => readPicked(missing, picked))
        for (const thread of unread) answer.set(thread, null)
        for (const row of rows) {
          const other = row.thread_id === null ? null : answer.get(row.thread_id)
          if (row.thread_id !== null && (other === null || other === undefined || row.run_id < other.run_id)) answer.set(row.thread_id, row)
        }
        for (const thread of unread) known.set(thread, answer.get(thread) ?? null)
      }

      return [...answer.values()]
        .filter(run => run !== null)
        .sort(newestFirst)
        .slice(0, filter.limit)
    })

  return {
    appendProgress: (runId: string, epoch: number, event: Extract<RunEventBody, { readonly _tag: 'Progress' }>) =>
      query('appendProgress')(
        Effect.gen(function* () {
          const at = yield* now
          const text = yield* encodeBody(event)
          const keys = yield* keysOf(runId)
          // The events with this key, and any written since the keys were read.
          const candidates = sql`(SELECT at, body FROM run_events WHERE ${sql.in('seq', keys.seqs.get(`progress:${event.phase}:${event.key}`) ?? [])}
              UNION ALL SELECT at, body FROM run_events WHERE run_id = ${runId} AND seq > ${keys.last?.seq ?? 0})`
          // A drive that re-reads a CLI's lines reports the calls it already reported: the same event is recorded once.
          const rows =
            yield* sql`INSERT INTO run_events (run_id, at, body) SELECT run_id, ${at}, ${text} FROM runs WHERE run_id = ${runId} AND epoch = ${epoch} AND state = 'running'
              AND NOT EXISTS (SELECT 1 FROM ${candidates} WHERE body = ${text}) RETURNING seq`
          if (rows.length === 0) return
          yield* sql`UPDATE runs SET last_activity_at = ${at} WHERE run_id = ${runId} AND NOT EXISTS (SELECT 1 FROM ${candidates}
              WHERE at < ${at} AND json_extract(body, '$._tag') = 'Progress' AND json_extract(body, '$.key') = ${event.key}
                AND json_extract(body, '$.phase') = ${event.phase})`
          yield* listeners.onEvent
        }),
      ),
    /** Names the account the drive holding `epoch` runs on; a superseded drive changes nothing. */
    setAccount: (run: { readonly runId: string; readonly epoch: number; readonly account: string }) =>
      query('setAccount')(
        Effect.gen(function* () {
          const rows = yield* sql`UPDATE runs SET account = ${run.account}
              WHERE run_id = ${run.runId} AND epoch = ${run.epoch} AND account IS NOT ${run.account} RETURNING run_id`
          if (rows.length > 0) yield* listeners.onEvent
        }),
      ),

    /** False when the run already exists: `runs.start` is idempotent on `runId`. */
    createRun: (run: NewRun) =>
      query('createRun')(
        Effect.gen(function* () {
          const at = yield* now
          const input = yield* encodeJson(run.input)
          const timeoutMillis = run.timeoutMillis ?? null
          const deadlineAt = run.timeoutMillis === undefined ? null : at + run.timeoutMillis
          const dependsOn = run.dependsOn === undefined || run.dependsOn === null ? null : JSON.stringify(run.dependsOn)
          yield* keepPin(run.pin)
          const rows =
            yield* sql`INSERT OR IGNORE INTO runs (run_id, kind, thread_id, input, snapshot, state, pin_identity, pin_plugins, created_at, updated_at, last_activity_at, parent_run_id, timeout_millis, deadline_at, project, exclusive_key, depends_on, handed_over, hidden)
              VALUES (${run.runId}, ${run.kind}, ${run.threadId}, ${input}, ${run.snapshot}, 'queued', ${run.pin.identity}, ${pinToStore(run.pin)}, ${at}, ${at}, ${at}, ${run.parentRunId ?? null}, ${timeoutMillis}, ${deadlineAt}, ${run.project ?? null}, ${run.exclusiveKey ?? null}, ${dependsOn}, ${run.handedOver === true ? 1 : 0}, ${run.hidden === true ? 1 : 0})
              RETURNING run_id`

          return rows.length > 0
        }),
      ),

    /**
     * True when `epoch` is still the run's claim and the run is being driven, checked and stamped in one conditional statement: of two writers
     * racing with the epochs they read, only the one holding the current claim gets a row back.
     */
    fence: (options: { readonly runId: string; readonly epoch: number }) =>
      query('fence')(
        Effect.flatMap(now, at =>
          Effect.map(
            sql`UPDATE runs SET updated_at = ${at} WHERE run_id = ${options.runId} AND epoch = ${options.epoch} AND state IN ('queued', 'running') RETURNING run_id`,
            rows => rows.length === 1,
          ),
        ),
      ),

    /** The driven run holding an exclusive key, if any. */
    liveExclusive: (key: string) =>
      query('liveExclusive')(
        Effect.map(Effect.flatMap(sql`SELECT run_id FROM runs WHERE exclusive_key = ${key} AND state IN ('queued', 'running')`, decodeRunIds), rows =>
          Option.fromUndefinedOr(rows[0]?.run_id),
        ),
      ),

    loadRun: (runId: string) =>
      query('loadRun')(
        Effect.map(Effect.flatMap(sql`SELECT ${runColumns} FROM runs WHERE run_id = ${runId}`, decodeRuns), rows => Option.fromUndefinedOr(rows[0])),
      ),

    /** The run ids starting with `prefix`, for resolving the short id a list prints (`resolveIdPrefix`). */
    matchingRunIds: (prefix: string) =>
      query('matchingRunIds')(
        Effect.map(Effect.flatMap(sql`SELECT run_id FROM runs WHERE run_id >= ${prefix} AND run_id < ${prefix + '\uffff'}`, decodeRunIds), rows =>
          rows.map(row => row.run_id),
        ),
      ),

    /** The thread ids runs recorded that start with `prefix` (that id alone when it is a whole one), for the short thread id a runs list prints. */
    matchingThreadIds: (prefix: string) =>
      query('matchingThreadIds')(
        Effect.gen(function* () {
          // Almost every caller has the full id: one seek, where the prefix walks all runs of that thread.
          const exact = yield* sql`SELECT thread_id AS run_id FROM runs WHERE thread_id = ${prefix} LIMIT 1`
          const rows =
            exact.length > 0
              ? exact
              : yield* sql`SELECT DISTINCT thread_id AS run_id FROM runs WHERE thread_id >= ${prefix} AND thread_id < ${prefix + '\uffff'}`
          const decoded = yield* decodeRunIds(rows)

          return decoded.map(row => row.run_id)
        }),
      ),

    listRuns: (filter: RunFilter) => query('listRuns')(Effect.flatMap(selectRuns(runColumns, filter), decodeRuns)),

    /** `listRuns` for a list's summaries: only the columns a summary reads (`RunSummaryRow`). */
    listRunSummaries: (filter: RunFilter) => query('listRunSummaries')(asksNewest(filter) ? newestOf(filter) : summariesOf(filter)),

    /**
     * Takes ownership of a run for one drive, leased to `owner` for `leaseMillis`. Every later drive write is fenced on
     * the returned epoch. `respectLease`: `None` while another owner's lease is live (recovery must not take it).
     */
    claim: (options: { readonly runId: string; readonly owner: string; readonly leaseMillis: number; readonly respectLease: boolean }) =>
      query('claim')(
        Effect.gen(function* () {
          const at = yield* now
          const free = options.respectLease ? sql`(lease_until IS NULL OR lease_until <= ${at} OR owner = ${options.owner})` : sql`1 = 1`
          const rows = yield* sql`UPDATE runs SET epoch = epoch + 1, updated_at = ${at}, owner = ${options.owner}, lease_until = ${at + options.leaseMillis},
              handed_over = 0, held_back = NULL, held_again_at = NULL, held_tries = 0
              WHERE run_id = ${options.runId} AND ${free} RETURNING epoch, held_shown`

          if (rows.length === 0) return Option.none<{ readonly epoch: number; readonly heldShown: boolean }>()
          const [claimed] = yield* decodeClaim(rows)

          return Option.some({ epoch: claimed.epoch, heldShown: claimed.held_shown > 0 })
        }),
      ),

    /**
     * Writes down why a run that did not end waits, unless another process drives it now; true when that is news. `again`:
     * the check itself failed, so the run is due for another one (`takeDueHolds`); without it the run waits for a person.
     * `queued`: only a place is missing, so it is looked at again soon however long it waited, and no person is asked.
     */
    holdBack: (options: {
      readonly runId: string
      readonly owner: string
      readonly reason: string
      readonly why: string
      readonly command: string
      readonly project: string | null
      readonly untrusted: boolean
      readonly again: boolean
      readonly queued: boolean
      /** How long the first check waits; absent, a second. */
      readonly afterMillis?: number
    }) =>
      query('holdBack')(
        Effect.gen(function* () {
          const at = yield* now
          const again = options.again
            ? sql`CASE WHEN held_again_at > ${at} THEN held_again_at ELSE ${at + (options.afterMillis ?? heldAgainMillis.first)} END`
            : sql`NULL`
          const free = sql`run_id = ${options.runId} AND state IN ${sql.in(unsettledStates)}
              AND (owner IS NULL OR owner = ${options.owner} OR lease_until IS NULL OR lease_until <= ${at})`
          const news = yield* sql`UPDATE runs SET held_back = ${options.reason}, held_why = ${options.why}, held_command = ${options.command},
                held_project = ${options.project}, held_untrusted = ${options.untrusted ? 1 : 0}, held_shown = 0
              WHERE ${free} AND held_back IS NOT ${options.reason} RETURNING run_id`
          yield* options.queued
            ? sql`UPDATE runs SET held_again_at = ${at + heldAgainMillis.first}, held_tries = 0 WHERE ${free}`
            : sql`UPDATE runs SET held_again_at = ${again} WHERE ${free}`

          return news.length > 0
        }),
      ),
    /**
     * The held runs whose check is due again, each given to one caller: the next check is set, twice as far off each time.
     * `only`: the runs the caller looks after; absent, every run.
     */
    takeDueHolds: (options: { readonly now: number; readonly limit: number; readonly only: Among }) =>
      query('takeDueHolds')(
        Effect.flatMap(
          sql`UPDATE runs SET held_tries = held_tries + 1,
                held_again_at = ${options.now} + MIN(${heldAgainMillis.most}, ${heldAgainMillis.first} * (2 << MIN(held_tries, 16)))
              WHERE run_id IN (SELECT r.run_id FROM runs r WHERE r.held_again_at <= ${options.now} AND r.state IN ${sql.in(unsettledStates)}
                AND ${amongRuns(options.only)} AND (r.lease_until IS NULL OR r.lease_until <= ${options.now}) ORDER BY r.held_again_at LIMIT ${options.limit})
              RETURNING ${runColumns}`,
          decodeRuns,
        ),
      ),
    /**
     * The held runs whose hold people do not know yet, or not that it now waits for them; each is given to one caller.
     */
    takeHoldsToShow: (options: { readonly owner: string; readonly runId: string }) =>
      query('takeHoldsToShow')(
        Effect.gen(function* () {
          const at = yield* now
          const level = sql`CASE WHEN held_again_at IS NULL OR held_tries >= ${heldTriesBeforePerson} THEN 2 ELSE 1 END`
          return yield* decodeRuns(
            yield* sql`UPDATE runs SET held_shown = ${level} WHERE held_back IS NOT NULL AND held_shown < ${level} AND run_id = ${options.runId}
              AND state IN ${sql.in(unsettledStates)} AND (owner IS NULL OR owner = ${options.owner} OR lease_until IS NULL OR lease_until <= ${at})
              RETURNING ${runColumns}`,
          )
        }),
      ),
    /** A project was trusted: the runs held because theirs was not are due for another check, by whichever process looks after them. */
    checkUntrustedAgain: query('checkUntrustedAgain')(
      Effect.flatMap(
        now,
        at => sql`UPDATE runs SET held_again_at = ${at}, held_tries = 0
          WHERE held_untrusted = 1 AND held_back IS NOT NULL AND held_again_at IS NULL AND state IN ${sql.in(unsettledStates)}`,
      ),
    ),
    /** The hold people were told of is over; true for the one caller that says so. */
    takeHoldShown: (runId: string) =>
      query('takeHoldShown')(
        Effect.map(
          sql`UPDATE runs SET held_shown = 0 WHERE run_id = ${runId} AND held_shown > 0 AND held_back IS NULL RETURNING run_id`,
          rows => rows.length > 0,
        ),
      ),
    /** Nothing waits on the check any more: no signal to apply, no work to start. */
    releaseHold: (runId: string) =>
      query('releaseHold')(Effect.asVoid(sql`UPDATE runs SET held_back = NULL, held_again_at = NULL, held_tries = 0 WHERE run_id = ${runId}`)),

    /** Where the run was written among all runs: which of two turns queued in the same millisecond was first. */
    writtenAs: (runId: string) =>
      query('writtenAs')(
        Effect.map(Effect.flatMap(sql`SELECT rowid AS written FROM runs WHERE run_id = ${runId}`, decodeWritten), ([row]) => row?.written ?? 0),
      ),

    /**
     * Takes one of `limit` agent-turn slots for a run about to be driven, by leasing its row to `owner`: counted and taken
     * in one statement, so two servers never take the last one twice (`atWork`). The turns standing before this one in the
     * line (`run_line`) have the first free slots, whichever server they wait on. `gone`: the run ended, or another server drives it. Answers the row's epoch when held.
     */
    reserveSlot: (options: {
      readonly runId: string
      readonly goesFirst: boolean
      readonly createdAt: number
      readonly owner: string
      readonly leaseMillis: number
      readonly limit: number | undefined
      readonly kinds: ReadonlyArray<string>
      readonly strandedMillis: number
    }) =>
      query('reserveSlot')(
        Effect.gen(function* () {
          const at = yield* now
          const free =
            options.limit === undefined
              ? sql`1 = 1`
              : sql`(SELECT COUNT(*) FROM ${atWork(at, options)} WHERE run_id <> ${options.runId})
                + (SELECT COUNT(*) FROM ${standing(at)} AND l.run_id <> ${options.runId}
                  AND (1 - l.goes_first, l.created_at, r.rowid)
                    < (${options.goesFirst ? 0 : 1}, ${options.createdAt}, (SELECT rowid FROM runs WHERE run_id = ${options.runId})))
                < ${options.limit}`
          const available = sql`run_id = ${options.runId} AND state NOT IN ('completed', 'cancelled')
              AND (owner IS NULL OR owner = ${options.owner} OR lease_until IS NULL OR lease_until <= ${at})`
          const rows =
            yield* sql`UPDATE runs SET owner = ${options.owner}, lease_until = ${at + options.leaseMillis} WHERE ${available} AND ${free} RETURNING epoch`
          if (rows.length > 0) return { _tag: 'held' as const, epoch: (yield* decodeEpoch(rows))[0].epoch }
          const still = yield* sql`SELECT run_id FROM runs WHERE ${available}`

          return still.length > 0 ? { _tag: 'full' as const } : { _tag: 'gone' as const }
        }),
      ),

    /** Says that these turns still wait for a slot here, for `forMillis`: a server that is gone holds no place in the line. */
    standInLine: (options: {
      readonly turns: ReadonlyArray<{ readonly runId: string; readonly goesFirst: boolean; readonly createdAt: number }>
      readonly forMillis: number
    }) =>
      query('standInLine')(
        Effect.gen(function* () {
          const at = yield* now
          yield* sql`DELETE FROM run_line WHERE until <= ${at}`
          const { turns } = options
          if (!Array.isReadonlyArrayNonEmpty(turns)) return
          const rows = Array.map(turns, turn => ({
            run_id: turn.runId,
            goes_first: turn.goesFirst ? 1 : 0,
            created_at: turn.createdAt,
            until: at + options.forMillis,
          }))
          yield* sql`INSERT INTO run_line ${sql.insert(rows)}
            ON CONFLICT (run_id) DO UPDATE SET goes_first = excluded.goes_first, created_at = excluded.created_at, until = excluded.until`
        }),
      ),
    leaveLine: (runIds: ReadonlyArray<string>) =>
      runIds.length === 0 ? Effect.void : query('leaveLine')(Effect.asVoid(sql`DELETE FROM run_line WHERE ${sql.in('run_id', runIds)}`)),
    /** The turns in line for a slot on every server, in the order they start. */
    line: () =>
      query('line')(
        Effect.gen(function* () {
          const rows =
            yield* sql`SELECT l.run_id AS run_id, l.goes_first AS goes_first FROM ${standing(yield* now)} ORDER BY l.goes_first DESC, l.created_at, r.rowid`

          return (yield* decodeLine(rows)).map(row => ({ runId: row.run_id, goesFirst: row.goes_first === 1 }))
        }),
      ),

    /** How many turns of `kinds` hold a slot now, on every server (`atWork`). */
    working: (options: { readonly kinds: ReadonlyArray<string>; readonly strandedMillis: number }) =>
      query('working')(
        Effect.gen(function* () {
          const [held] = yield* decodeCount(yield* sql`SELECT COUNT(*) AS count FROM ${atWork(yield* now, options)}`)

          return held?.count ?? 0
        }),
      ),

    /** Extends the lease of the drive holding `epoch`; false once a newer claim superseded it. */
    heartbeat: (options: { readonly runId: string; readonly epoch: number; readonly leaseMillis: number }) =>
      query('heartbeat')(
        Effect.flatMap(now, at =>
          Effect.map(
            sql`UPDATE runs SET lease_until = ${at + options.leaseMillis} WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING run_id`,
            rows => rows.length > 0,
          ),
        ),
      ),

    /** The drive holding `epoch` ended (parked, finished or interrupted): any process may take the run at once. */
    releaseLease: (options: { readonly runId: string; readonly epoch: number }) =>
      query('releaseLease')(
        Effect.map(
          sql`UPDATE runs SET owner = NULL, lease_until = NULL WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING run_id`,
          freed => freed.length > 0,
        ),
      ),

    /**
     * Counts one restart recovery of this run and answers the new total, fenced on the claim epoch. The count is the
     * run's own row, so the process that redrives it next reads the number the crashed one wrote. A recovery that got
     * past the point the last one died at (the run committed an activity or reported a step since) starts the streak at
     * 1 again, or at 0 after a handover. A handover that got nowhere counts like a crash: a run hung on one tool call is
     * handed over at every deploy, and only this stops it (2026-12-19, run 6f515acc driven 24h).
     */
    countRedrive: (options: { readonly runId: string; readonly epoch: number; readonly handedOver: boolean }) =>
      query('countRedrive')(
        Effect.gen(function* () {
          const keys = yield* keysOf(options.runId)
          // The reports read so far, and any written since.
          const point = sql`(SELECT COUNT(*) FROM run_activities WHERE run_id = ${options.runId}) + ${keys.reports}
              + (SELECT COUNT(*) FROM run_events WHERE run_id = ${options.runId} AND seq > ${keys.last?.seq ?? 0} AND body LIKE '{"_tag":"Progress"%')`
          const rows = yield* sql`UPDATE runs SET
              redrives = CASE WHEN ${point} > redrive_point THEN ${options.handedOver ? 0 : 1} ELSE redrives + 1 END,
              redrive_point = ${point}
              WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING redrives`
          const counted = yield* decodeRedrives(rows)
          yield* fenced(options.runId, options.epoch)(counted)

          return counted[0].redrives
        }),
      ),

    /**
     * What earlier drives left of this activity: how many times they started it (a drive after a restart goes on from that
     * attempt), and whether nobody knows how far its effect got (`cutOff`): a start after its last recorded failure has no
     * end, and running it again is not safe by both what that start declared and what the plugin declares now.
     */
    activityStarts: (options: { readonly runId: string; readonly idempotencyKey: string; readonly repeatable: boolean }) =>
      query('activityStarts')(
        Effect.map(keysOf(options.runId), keys => {
          const of = (kind: string) => keys.seqs.get(`${kind}:${options.idempotencyKey}`) ?? []
          const [safe, unsafe, failed] = [of('start-repeatable'), of('start'), of('failed').at(-1) ?? 0]
          const lost = (seqs: ReadonlyArray<number>) => (seqs.at(-1) ?? 0) > failed
          return { starts: safe.length + unsafe.length, cutOff: lost(unsafe) || (lost(safe) && !options.repeatable) }
        }),
      ),

    /** Remembers a handover: the process that takes this run over spends no redrive on it unless it got nowhere. */
    markHandedOver: (options: { readonly runId: string; readonly owner: string }) =>
      query('markHandedOver')(
        sql`UPDATE runs SET handed_over = 1 WHERE run_id = ${options.runId} AND owner = ${options.owner} AND state IN ('running', 'waitingApproval')`,
      ),

    /**
     * Running runs nothing heard of for `before` millis or more: no run update and no progress event at or after `before`.
     * A run still driven by a hung process keeps its lease alive, so the stall watchdog settles these past the lease.
     * A run whose last event is newer is told apart by that one event. The others are compared by the newest time among
     * their events, which the journal remembers (`keysOf`): a look reads only the events written since the last one, where
     * it read every event of each quiet run again (`verification/bench/run-events`).
     */
    stalledRuns: (options: { readonly before: number; readonly limit: number; readonly among: Among }) =>
      query('stalledRuns')(
        Effect.gen(function* () {
          const quiet = yield* decodeRunIds(
            yield* sql`SELECT r.run_id FROM runs r WHERE r.state = 'running' AND ${amongRuns(options.among)} AND r.updated_at <= ${options.before}
                AND COALESCE((SELECT e.at FROM run_events e WHERE e.run_id = r.run_id ORDER BY e.seq DESC LIMIT 1), 0) <= ${options.before}
                ORDER BY r.updated_at`,
          )
          const stalled: Array<(typeof quiet)[number]> = []
          // One run after the other, and none once there are enough.
          yield* Effect.forEach(
            quiet,
            run =>
              stalled.length >= options.limit
                ? Effect.void
                : Effect.map(keysOf(run.run_id), keys => {
                    if ((keys.latestAt ?? 0) <= options.before) stalled.push(run)
                  }),
            { discard: true },
          )

          return stalled
        }),
      ),

    /**
     * Running runs with a tool call that got no result while nothing moved since `before`: the call's `started` progress
     * has no `succeeded` or `failed` after it, and the run's last progress is at or before `before`. A call started in
     * the background never counts, and one with its own time limit counts only once that limit passed by `now`. One row
     * per run, its oldest open call.
     */
    hungCalls: (options: { readonly before: number; readonly now: number; readonly limit: number; readonly among: Among }) =>
      query('hungCalls')(
        Effect.gen(function* () {
          // A run's last activity is its newest report of a new step, so a later one says something moved.
          const quiet = yield* decodeRunIds(
            yield* sql`SELECT r.run_id FROM runs r WHERE r.state = 'running' AND ${amongRuns(options.among)} AND r.last_activity_at <= ${options.before}
                ORDER BY r.run_id`,
          )
          const oldestOpenCall = Effect.fnUntraced(function* (runId: string) {
            const keys = yield* keysOf(runId)
            const open = [...keys.open.values()].flat()
            if (open.length === 0 || keys.reportedAt === null || keys.reportedAt > options.before) return []
            // An event since the keys were read may be the answer: the next look decides.
            const rows = yield* sql`SELECT s.run_id, json_extract(s.body, '$.key') AS key, json_extract(s.body, '$.label') AS label
                FROM run_events s JOIN runs r ON r.run_id = s.run_id
                WHERE ${sql.in('s.seq', open)} AND r.state = 'running'
                  AND COALESCE(json_extract(s.body, '$.background'), 0) = 0
                  AND s.at + COALESCE(json_extract(s.body, '$.timeoutMillis'), 0) <= ${options.now}
                  AND NOT EXISTS (SELECT 1 FROM run_events e WHERE e.run_id = ${runId} AND e.seq > ${keys.last?.seq ?? 0})
                ORDER BY s.seq LIMIT 1`

            return yield* decodeHungCalls(rows)
          })
          const hung: Array<typeof HungCallRow.Type> = []
          // One run after the other, and none once there are enough.
          yield* Effect.forEach(
            quiet,
            run => (hung.length >= options.limit ? Effect.void : Effect.map(oldestOpenCall(run.run_id), calls => void hung.push(...calls))),
            { discard: true },
          )

          return hung
        }),
      ),

    /**
     * Says that this server takes the runs short commands leave, under which settings and on which plugins, now and at
     * each call. `pin` is null until the server's kernel is up.
     */
    seenTaking: (options: {
      readonly taker: string
      readonly pid: number
      readonly at: number
      readonly settings: string | null
      readonly pin: PinRef | null
    }) =>
      query('seenTaking')(
        Effect.gen(function* () {
          const pin = options.pin === null ? null : yield* encodeTakerPin(options.pin)
          yield* sql`INSERT INTO run_takers (taker, pid, seen_at, settings, pin) VALUES (${options.taker}, ${options.pid}, ${options.at}, ${options.settings}, ${pin})
            ON CONFLICT (taker) DO UPDATE SET seen_at = excluded.seen_at, settings = excluded.settings, pin = excluded.pin`
        }),
      ),
    stopTaking: (taker: string) => query('stopTaking')(Effect.asVoid(sql`DELETE FROM run_takers WHERE taker = ${taker}`)),
    forgetTakers: (before: number) => query('forgetTakers')(Effect.asVoid(sql`DELETE FROM run_takers WHERE seen_at < ${before}`)),
    /** The processes that said since `after` that they take left runs; one that was killed is still listed. */
    takers: (after: number) => query('takers')(Effect.flatMap(sql`SELECT DISTINCT pid, settings, pin FROM run_takers WHERE seen_at >= ${after}`, decodeTakers)),
    /**
     * Runs whose driver is gone: its lease lapsed in `(since, at]`, or it released its lease without settling (a process
     * that stopped while running). A `queued` run no drive ever claimed has no lease, so it counts from its last write:
     * its starter had `graceMillis` to drive it, and one a short command left to the server (`handed_over`) had no starter
     * to wait for. A live lease is never listed, nor a run held back for its project's own settings: a person runs that one.
     */
    lapsedRuns: (options: { readonly since: number; readonly at: number; readonly graceMillis: number; readonly limit: number }) =>
      query('lapsedRuns')(
        Effect.flatMap(
          sql`SELECT ${runColumns} FROM runs WHERE state IN ('queued', 'running') AND held_back IS NULL
              AND (((owner IS NULL OR lease_until IS NULL) AND (state = 'running' OR handed_over = 1 OR updated_at <= ${options.at - options.graceMillis}))
                OR (lease_until > ${options.since} AND lease_until <= ${options.at}))
              ORDER BY run_id LIMIT ${options.limit}`,
          decodeRuns,
        ),
      ),

    /**
     * Runs whose request waits inside a drive that is gone (`pendingApproval.live`): the drive's lease lapsed between
     * `since` and `at`, or it gave the lease up without settling the run. One held for its project's settings is not listed.
     */
    lapsedAsks: (options: { readonly since: number; readonly at: number; readonly limit: number }) =>
      query('lapsedAsks')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT run_id FROM runs WHERE state = 'waitingApproval' AND held_back IS NULL AND json_extract(snapshot, '$.context.pendingApproval.live') = 1
                AND (owner IS NULL OR lease_until IS NULL OR (lease_until > ${options.since} AND lease_until <= ${options.at}))
                ORDER BY run_id LIMIT ${options.limit}`,
            decodeRunIds,
          ),
          rows => rows.map(row => row.run_id),
        ),
      ),

    /**
     * The runs `owner` drives now: rows it claimed and has not released. A parked run released its lease, and a run
     * another process took over names that owner, so neither lists here.
     */
    drivenBy: (options: { readonly owner: string }) =>
      query('drivenBy')(Effect.flatMap(sql`SELECT run_id FROM runs WHERE owner = ${options.owner} ORDER BY run_id`, decodeRunIds)),

    /** The lifecycle snapshot and its event land together or not at all. */
    saveSnapshot: (snapshot: Snapshot) =>
      atomically(
        'saveSnapshot',
        Effect.gen(function* () {
          const at = yield* now
          const output = snapshot.output === undefined ? null : yield* encodeJson(snapshot.output)
          const rows = yield* sql`UPDATE runs SET snapshot = ${snapshot.snapshot}, state = ${snapshot.event.state}, updated_at = ${at},
              output = COALESCE(${output}, output)
              WHERE run_id = ${snapshot.runId} AND epoch = ${snapshot.epoch} RETURNING run_id`
          yield* fenced(snapshot.runId, snapshot.epoch)(rows)
          yield* insertEvent(snapshot.runId, at, snapshot.event)
        }),
      ),

    repin: (options: { readonly runId: string; readonly epoch: number; readonly pin: PinRef }) =>
      query('repin')(
        Effect.flatMap(
          Effect.andThen(keepPin(options.pin), now),
          at => sql`UPDATE runs SET pin_identity = ${options.pin.identity}, pin_plugins = ${pinToStore(options.pin)}, updated_at = ${at}
              WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING run_id`,
        ),
      ).pipe(Effect.flatMap(fenced(options.runId, options.epoch))),

    /** Unfenced: a superseded drive adding plugins only widens what recovery treats as a dependency. */
    recordDependencies: (options: { readonly runId: string; readonly plugins: ReadonlyArray<string> }) =>
      query('recordDependencies')(sql`UPDATE runs SET depends_on = ${JSON.stringify(options.plugins)} WHERE run_id = ${options.runId}`.pipe(Effect.asVoid)),

    findActivity: (runId: string, name: string) =>
      query('findActivity')(
        Effect.map(
          Effect.flatMap(sql`SELECT name, result, committed_at FROM run_activities WHERE run_id = ${runId} AND name = ${name}`, decodeActivities),
          rows => Option.map(Option.fromUndefinedOr(rows[0]), row => row.result),
        ),
      ),

    activities: (runId: string) =>
      query('activities')(
        Effect.flatMap(sql`SELECT name, result, committed_at FROM run_activities WHERE run_id = ${runId} ORDER BY committed_at, name`, decodeActivities),
      ),

    /** The result and its `committed` event land together, fenced on the claim epoch. */
    commitActivity: (options: {
      readonly runId: string
      readonly epoch: number
      readonly name: string
      readonly idempotencyKey: string
      readonly result: string
      /** The activity declared a `compensate` effect: a saga replay collects it. */
      readonly compensable?: boolean | undefined
      readonly status?: 'committed' | 'skipped' | undefined
      /**
       * A wait this result is the outcome of: its `run_waits` row settles in this same transaction, so a crash never
       * leaves an outcome committed under a row that still looks open.
       */
      readonly settlesWait?: string | undefined
    }) =>
      atomically(
        'commitActivity',
        Effect.gen(function* () {
          const at = yield* now
          const rows = yield* sql`INSERT INTO run_activities (run_id, name, result, epoch, committed_at, compensable)
              SELECT ${options.runId}, ${options.name}, ${options.result}, ${options.epoch}, ${at}, ${options.compensable === true ? 1 : 0}
              WHERE (SELECT epoch FROM runs WHERE run_id = ${options.runId}) = ${options.epoch} RETURNING run_id`
          yield* fenced(options.runId, options.epoch)(rows)
          yield* insertEvent(options.runId, at, {
            _tag: 'Activity',
            name: options.name,
            idempotencyKey: options.idempotencyKey,
            status: options.status ?? 'committed',
            error: null,
          })
          if (options.settlesWait !== undefined)
            yield* sql`UPDATE run_waits SET settled_at = ${at} WHERE run_id = ${options.runId} AND key = ${options.settlesWait} AND settled_at IS NULL`
        }),
      ),

    /** Informational events (activity started or failed) are not fenced: they describe what a driver attempted. */
    appendEvent: (runId: string, body: RunEventBody) =>
      query('appendEvent')(Effect.flatMap(now, at => insertEvent(runId, at, body))).pipe(Effect.andThen(listeners.onEvent)),

    events: (filter: { readonly runId?: string | undefined; readonly after: number; readonly limit: number }) =>
      query('events')(
        Effect.flatMap(
          filter.runId === undefined
            ? sql`SELECT e.seq, e.run_id, e.at, e.body, EXISTS (SELECT 1 FROM runs INDEXED BY runs_hidden WHERE run_id = e.run_id AND hidden = 1) AS hidden FROM run_events e WHERE e.seq > ${filter.after} ORDER BY e.seq LIMIT ${filter.limit}`
            : sql`SELECT e.seq, e.run_id, e.at, e.body, EXISTS (SELECT 1 FROM runs INDEXED BY runs_hidden WHERE run_id = e.run_id AND hidden = 1) AS hidden FROM run_events e WHERE e.run_id = ${filter.runId} AND e.seq > ${filter.after} ORDER BY e.seq LIMIT ${filter.limit}`,
          decodeEvents,
        ),
      ),

    /** Answered from `runs_thread_kind` alone, whatever a thread's runs hold. */
    countByKind: (threadId: string) =>
      query('countByKind')(Effect.flatMap(sql`SELECT kind, COUNT(*) AS runs FROM runs WHERE thread_id = ${threadId} GROUP BY kind`, decodeKindCounts)),

    /** Along `runs_thread` from a place on: the thread's older runs are not opened. */
    changedSince: (filter: { readonly threadId: string; readonly after: { readonly updatedAt: number; readonly runId: string }; readonly limit: number }) =>
      query('changedSince')(
        Effect.flatMap(
          sql`SELECT run_id AS "runId", kind, state, created_at AS "createdAt", updated_at AS "updatedAt" FROM runs
            WHERE thread_id = ${filter.threadId} AND (updated_at, run_id) > (${filter.after.updatedAt}, ${filter.after.runId})
            ORDER BY updated_at, run_id LIMIT ${filter.limit}`,
          rows => Effect.map(decodeChangedRuns(rows), runs => runs.map(({ state, ...run }) => ({ ...run, ended: RunStates.isTerminal(state) }))),
        ),
      ),

    /** The events of a thread's runs and of the runs they started (its subagents), in `(after, upto]`. */
    threadEvents: (filter: { readonly threadId: string; readonly after: number; readonly upto: number; readonly limit: number }) =>
      query('threadEvents')(
        Effect.flatMap(
          sql`SELECT e.seq, e.run_id, e.at, e.body, EXISTS (SELECT 1 FROM runs INDEXED BY runs_hidden WHERE run_id = e.run_id AND hidden = 1) AS hidden FROM run_events e
              LEFT JOIN runs r ON r.run_id = e.run_id
              LEFT JOIN runs parent ON parent.run_id = r.parent_run_id
              WHERE e.seq > ${filter.after} AND e.seq <= ${filter.upto}
                AND (r.thread_id = ${filter.threadId} OR parent.thread_id = ${filter.threadId})
              ORDER BY e.seq LIMIT ${filter.limit}`,
          decodeEvents,
        ),
      ),

    latestSeq: query('latestSeq')(Effect.map(Effect.flatMap(sql`SELECT COALESCE(MAX(seq), 0) AS due FROM run_events`, decodeDue), rows => rows[0]?.due ?? 0)),

    /** At-least-once delivery collapses here: a signal id is recorded once. */
    recordSignal: (options: { readonly runId: string; readonly signalId: string; readonly kind: SignalKind; readonly payload: typeof SignalPayload.Type }) =>
      query('recordSignal')(
        Effect.gen(function* () {
          const at = yield* now
          const payload = yield* encodePayload(options.payload)
          const rows = yield* sql`INSERT OR IGNORE INTO run_signals (run_id, signal_id, kind, payload, received_at)
              VALUES (${options.runId}, ${options.signalId}, ${options.kind}, ${payload}, ${at}) RETURNING signal_id`

          return rows.length > 0
        }),
      ).pipe(Effect.tap(recorded => (recorded ? listeners.onSignal : Effect.void))),

    /** Latches an event for a run not parked on it yet; false when one is already latched, so the first delivery wins. */
    latchEvent: (options: { readonly runId: string; readonly event: string; readonly by: string; readonly data: typeof Schema.Json.Type | undefined }) =>
      query('latchEvent')(
        Effect.gen(function* () {
          const at = yield* now
          const data = options.data === undefined ? null : yield* encodeJson(options.data)
          const rows = yield* sql`INSERT OR IGNORE INTO run_latched_events (run_id, event, by, data, received_at)
              VALUES (${options.runId}, ${options.event}, ${options.by}, ${data}, ${at}) RETURNING run_id`

          return rows.length > 0
        }),
      ),

    /** Takes the event latched for a run, at most once: whoever deletes the row delivers it. */
    takeLatchedEvent: (options: { readonly runId: string; readonly event: string }) =>
      query('takeLatchedEvent')(
        Effect.map(
          Effect.flatMap(sql`DELETE FROM run_latched_events WHERE run_id = ${options.runId} AND event = ${options.event} RETURNING by, data`, decodeLatched),
          rows => Option.fromUndefinedOr(rows[0]),
        ),
      ),

    pendingSignals: (runId: string) =>
      query('pendingSignals')(
        Effect.flatMap(
          sql`SELECT signal_id, kind, payload FROM run_signals WHERE run_id = ${runId} AND consumed_at IS NULL AND kind != 'skip' ORDER BY received_at, signal_id`,
          decodeSignals,
        ),
      ),

    /** Records a parked wait; idempotent on `(run, key)`, so a replayed suspension does not duplicate it. */
    recordWait: (wait: { readonly runId: string; readonly key: string; readonly kind: string; readonly until: number | null; readonly event: string | null }) =>
      query('recordWait')(
        Effect.flatMap(
          now,
          at => sql`INSERT OR IGNORE INTO run_waits (run_id, key, kind, due_at, event, created_at)
              VALUES (${wait.runId}, ${wait.key}, ${wait.kind}, ${wait.until}, ${wait.event}, ${at})`,
        ),
      ),

    settleWait: (runId: string, key: string) =>
      query('settleWait')(
        Effect.flatMap(now, at => sql`UPDATE run_waits SET settled_at = ${at} WHERE run_id = ${runId} AND key = ${key} AND settled_at IS NULL`),
      ),

    /** Open waits of runs still parked in `waiting` whose deadline passed. */
    dueWaits: (options: { readonly now: number; readonly limit: number; readonly except: ReadonlyArray<string>; readonly among: Among }) =>
      query('dueWaits')(
        Effect.flatMap(
          sql`SELECT w.run_id, w.key, w.kind, w.due_at, w.event FROM run_waits w JOIN runs r ON r.run_id = w.run_id
              WHERE w.settled_at IS NULL AND r.state = 'waiting' AND ${amongRuns(options.among)}
                AND w.due_at IS NOT NULL AND w.due_at <= ${options.now}
                AND w.run_id NOT IN (SELECT value FROM json_each(${JSON.stringify(options.except)}))
              ORDER BY w.due_at LIMIT ${options.limit}`,
          decodeWaits,
        ),
      ),

    /** The earliest open deadline, so the timer fiber sleeps exactly until it: an open wait, a run's timeout or a check made again. */
    nextDue: (options: { readonly except: ReadonlyArray<string>; readonly holds: Among; readonly among: Among }) =>
      query('nextDue')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT MIN(due) AS due FROM (SELECT w.due_at AS due FROM run_waits w JOIN runs r ON r.run_id = w.run_id
                WHERE w.settled_at IS NULL AND r.state = 'waiting' AND ${amongRuns(options.among)} AND w.due_at IS NOT NULL
                  AND w.run_id NOT IN (SELECT value FROM json_each(${JSON.stringify(options.except)}))
              UNION ALL SELECT MAX(r.held_again_at, COALESCE(r.lease_until, 0)) AS due FROM runs r
                WHERE r.held_again_at IS NOT NULL AND ${amongRuns(options.holds)} AND r.state IN ${sql.in(unsettledStates)}
              UNION ALL SELECT r.deadline_at AS due FROM runs r WHERE r.deadline_at IS NOT NULL AND ${amongRuns(options.among)}
                AND r.state IN ('queued', 'waiting', 'waitingApproval', 'paused'))`,
            decodeDue,
          ),
          rows => Option.fromNullishOr(rows[0]?.due),
        ),
      ),

    /** Parked runs whose timeout deadline passed, oldest deadline first. */
    dueDeadlines: (options: { readonly now: number; readonly limit: number; readonly among: Among }) =>
      query('dueDeadlines')(
        Effect.flatMap(
          sql`SELECT r.run_id, r.timeout_millis FROM runs r WHERE r.deadline_at IS NOT NULL AND r.deadline_at <= ${options.now}
              AND ${amongRuns(options.among)} AND r.state IN ('queued', 'waiting', 'waitingApproval', 'paused') ORDER BY r.deadline_at LIMIT ${options.limit}`,
          decodeDeadlines,
        ),
      ),

    /**
     * Clears a deadline before cancelling the run: the one fire that did it, across processes. False means another
     * enforcer (the drive's own race, another process's timer) already took it.
     */
    expireDeadline: (runId: string) =>
      query('expireDeadline')(
        Effect.map(sql`UPDATE runs SET deadline_at = NULL WHERE run_id = ${runId} AND deadline_at IS NOT NULL RETURNING run_id`, rows => rows.length > 0),
      ),

    /** `runs.retry` moves the deadline to now + the stored timeout; a kind without one keeps none. */
    rearmDeadline: (options: { readonly runId: string; readonly epoch: number }) =>
      query('rearmDeadline')(
        Effect.flatMap(
          now,
          at =>
            sql`UPDATE runs SET deadline_at = ${at} + timeout_millis WHERE run_id = ${options.runId} AND epoch = ${options.epoch}
              AND timeout_millis IS NOT NULL`,
        ),
      ),

    /** Runs parked on `event`, optionally one run. */
    waitingFor: (options: { readonly event: string; readonly runId?: string | undefined }) =>
      query('waitingFor')(
        Effect.flatMap(
          options.runId === undefined
            ? sql`SELECT w.run_id, w.key, w.kind, w.due_at, w.event FROM run_waits w JOIN runs r ON r.run_id = w.run_id
                  WHERE w.settled_at IS NULL AND r.state = 'waiting' AND w.event = ${options.event} ORDER BY w.created_at LIMIT 1000`
            : sql`SELECT w.run_id, w.key, w.kind, w.due_at, w.event FROM run_waits w JOIN runs r ON r.run_id = w.run_id
                  WHERE w.settled_at IS NULL AND r.state = 'waiting' AND w.event = ${options.event} AND w.run_id = ${options.runId}`,
          decodeWaits,
        ),
      ),

    /** The unconsumed `runs.skip` value for one activity, if any. */
    pendingSkip: (runId: string, activity: string) =>
      query('pendingSkip')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT signal_id, kind, payload FROM run_signals WHERE run_id = ${runId} AND kind = 'skip' AND consumed_at IS NULL
                AND json_extract(payload, '$.key') = ${activity} ORDER BY received_at LIMIT 1`,
            decodeSignals,
          ),
          rows => Option.fromUndefinedOr(rows[0]),
        ),
      ),

    /** How many committed activities declared a compensation and have not been compensated yet. */
    compensableCount: (runId: string) =>
      query('compensableCount')(
        Effect.map(
          Effect.flatMap(sql`SELECT COUNT(*) AS count FROM run_activities WHERE run_id = ${runId} AND compensable = 1`, decodeCount),
          rows => rows[0]?.count ?? 0,
        ),
      ),

    /** Moves the saga state and journals it, fenced on the claim. */
    setCompensation: (options: {
      readonly runId: string
      readonly epoch: number
      readonly state: CompensationState
      readonly steps: number
      readonly error: string | null
    }) =>
      atomically(
        'setCompensation',
        Effect.gen(function* () {
          const at = yield* now
          const rows = yield* sql`UPDATE runs SET compensation = ${options.state}, compensation_error = ${options.error}, updated_at = ${at}
              WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING run_id`
          yield* fenced(options.runId, options.epoch)(rows)
          yield* insertEvent(options.runId, at, { _tag: 'Compensation', state: options.state, steps: options.steps, error: options.error })
        }),
      ),

    /**
     * Runs recovery could act on that record no project: started before `runs.project` existed (or without a project
     * scope). Recovery adopts the ones whose thread belongs to its project; the rest stay parked for their own project.
     *
     * It starts from what is open (open runs, unconsumed signals, unsettled child waits, undecided and unfinished sagas)
     * and looks those runs up by id: `+project` keeps SQLite off `runs_project`, which holds every finished run that
     * records no project. Reading those took 6.5 s of each server start (9,800 runs, 2026-12-24).
     */
    legacyRuns: query('legacyRuns')(
      Effect.flatMap(
        sql`SELECT run_id, thread_id, state FROM runs WHERE +project IS NULL AND run_id IN (
            SELECT run_id FROM runs WHERE project IS NULL AND state IN ('queued', 'running')
            UNION ALL SELECT run_id FROM run_signals WHERE consumed_at IS NULL AND kind != 'skip'
            UNION ALL SELECT r.run_id FROM (${declaredUndo}) CROSS JOIN runs r ON r.run_id = declared
              WHERE r.project IS NULL AND r.state IN ('failed', 'cancelled') AND r.compensation IS NULL
            UNION ALL SELECT run_id FROM runs WHERE compensation IN ('pending', 'running')
            UNION ALL SELECT p.run_id FROM run_waits w JOIN runs p ON p.run_id = w.run_id JOIN runs c ON c.run_id = substr(w.event, length('run.child:') + 1)
              WHERE w.kind = 'child' AND w.settled_at IS NULL AND w.event LIKE 'run.child:%' AND p.state = 'waiting' AND c.state IN ${sql.in(RunStates.terminal)}
          ) LIMIT 1000`,
        decodeLegacyRuns,
      ),
    ),

    children: (parentRunId: string) =>
      query('children')(
        Effect.flatMap(sql`SELECT ${runColumns} FROM runs WHERE parent_run_id = ${parentRunId} ORDER BY created_at, rowid LIMIT 1000`, decodeRuns),
      ),

    /**
     * Settled runs whose saga was never decided: `failed` or `cancelled`, no compensation state, but a committed
     * activity that declared one. A crash between the settle and the first saga write leaves the run there.
     *
     * It starts from the steps that declared an undo. From the 651 failed and cancelled runs it read all their stored
     * steps, 11,300 pages and 3.1 s from a cold disk, to find none (2026-12-24).
     */
    undecidedSagas: (scope?: ProjectScope) =>
      query('undecidedSagas')(
        Effect.flatMap(
          sql`SELECT ${runColumns} FROM (${declaredUndo}) CROSS JOIN runs ON run_id = declared
              WHERE state IN ('failed', 'cancelled') AND compensation IS NULL AND ${inScope(scope)} LIMIT 1000`,
          decodeRuns,
        ),
      ),

    /**
     * Runs settled with a signal a crash left unconsumed: nobody will ever apply it (recovery consumes those).
     * `CROSS JOIN` starts from the open signals, a few at most, instead of every run that ended.
     */
    settledWithSignals: (scope?: ProjectScope) =>
      query('settledWithSignals')(
        Effect.flatMap(
          sql`SELECT run_id FROM (SELECT DISTINCT run_id AS signalled FROM run_signals WHERE consumed_at IS NULL AND kind != 'skip')
              CROSS JOIN runs ON run_id = signalled
              WHERE state IN ${sql.in(RunStates.terminal)} AND ${inScope(scope)} LIMIT 1000`,
          decodeRunIds,
        ),
      ),

    /** Consumes every open signal of a run: what a drive's boundary does before it acts, and recovery for a settled run. */
    consumeSignals: (runId: string) =>
      query('consumeSignals')(
        Effect.flatMap(now, at => sql`UPDATE run_signals SET consumed_at = ${at} WHERE run_id = ${runId} AND consumed_at IS NULL AND kind != 'skip'`),
      ),

    /**
     * Open child waits of parked parents whose child already settled: a crash lost the wake, recovery redelivers it.
     * It starts from the open waits and finds each child by its id, instead of matching every run that ended with them.
     */
    settledChildWaits: (scope?: ProjectScope) =>
      query('settledChildWaits')(
        Effect.flatMap(
          sql`SELECT w.run_id, w.key, w.kind, w.due_at, w.event FROM run_waits w
              CROSS JOIN runs c ON c.run_id = substr(w.event, length('run.child:') + 1)
              WHERE w.kind = 'child' AND w.settled_at IS NULL AND w.event = 'run.child:' || c.run_id AND c.state IN ${sql.in(RunStates.terminal)}
                AND w.run_id IN (SELECT run_id FROM runs WHERE state = 'waiting' AND ${inScope(scope)})
              LIMIT 1000`,
          decodeWaits,
        ),
      ),

    /**
     * Parked runs that still have an unconsumed signal: a crash between recording a signal and the drive that applies
     * it leaves the run there, and no list calls it stranded. Recovery drives these.
     */
    parkedWithSignals: (scope?: ProjectScope) =>
      query('parkedWithSignals')(
        Effect.flatMap(
          sql`SELECT ${runColumns} FROM runs WHERE state IN ('waiting', 'waitingApproval', 'paused') AND ${inScope(scope)}
              AND EXISTS (SELECT 1 FROM run_signals s WHERE s.run_id = runs.run_id AND s.consumed_at IS NULL AND s.kind != 'skip')
              LIMIT 1000`,
          decodeRuns,
        ),
      ),

    /** Not fenced: a record describes what a step saw, and a superseded driver's view is still what it saw. */
    putRecord: (options: { readonly runId: string; readonly name: string; readonly data: typeof Schema.Json.Type }) =>
      query('putRecord')(
        Effect.gen(function* () {
          const at = yield* now
          const { data, shared } = splitRecord(options.data)
          if (shared !== null) {
            const text = yield* encodeJson(data)
            // A shared value is never deleted, so the record written after it always finds it.
            yield* sql`INSERT OR IGNORE INTO run_shared_values (value) VALUES (${shared.value})`
            const stored = yield* sql`INSERT OR REPLACE INTO run_records (run_id, name, at, data, shared_field, shared_id)
              SELECT ${options.runId}, ${options.name}, ${at}, ${text}, ${shared.field}, id FROM run_shared_values
              WHERE value = ${shared.value} AND ${sql.literal(listsStoredOnce)} RETURNING run_id`
            if (stored.length > 0) return
          }
          const whole = yield* encodeJson(options.data)
          yield* sql`INSERT OR REPLACE INTO run_records (run_id, name, at, data) VALUES (${options.runId}, ${options.name}, ${at}, ${whole})`
        }),
      ),

    /**
     * Seeds a fork: copies the named committed steps of `from` into the new run `to`, in order, each with its
     * `committed` event, so the new run replays them and its own replay sees the same order. Plus their records.
     */
    copySteps: (options: { readonly from: string; readonly to: string; readonly names: ReadonlyArray<string> }) =>
      atomically(
        'copySteps',
        Effect.gen(function* () {
          const at = yield* now
          for (const name of options.names) {
            yield* sql`INSERT INTO run_activities (run_id, name, result, epoch, committed_at, compensable)
                SELECT ${options.to}, name, result, 0, ${at}, compensable FROM run_activities WHERE run_id = ${options.from} AND name = ${name}`
            yield* sql`INSERT OR REPLACE INTO run_records (run_id, name, at, data, shared_field, shared_id)
                SELECT ${options.to}, name, at, data, shared_field, shared_id FROM run_records WHERE run_id = ${options.from} AND name = ${name}`
            yield* insertEvent(options.to, at, { _tag: 'Activity', name, idempotencyKey: `${options.from}/${name}`, status: 'committed', error: null })
          }
        }),
      ),

    /**
     * Settled top-level runs (no saga pending or running) last updated before `before`, oldest first, leaving out the
     * `keepLatest` most recently updated settled ones.
     */
    prunable: (options: { readonly before: number; readonly keepLatest: number; readonly limit: number }) =>
      query('prunable')(
        Effect.flatMap(
          sql`SELECT ${runColumns} FROM runs WHERE parent_run_id IS NULL AND state IN ${sql.in(RunStates.terminal)}
              AND (compensation IS NULL OR compensation IN ('done', 'failed')) AND updated_at < ${options.before}
              AND run_id NOT IN (SELECT run_id FROM runs WHERE parent_run_id IS NULL AND state IN ${sql.in(RunStates.terminal)}
                ORDER BY updated_at DESC, run_id DESC LIMIT ${options.keepLatest})
              ORDER BY updated_at LIMIT ${options.limit}`,
          decodeRuns,
        ),
      ),

    /**
     * Every run row, and the settled top-level ones `runs.prune` could delete: all settled ones less the settled children.
     * Three counts, because each is answered by an index: one pass over the table reads every run's input and snapshot.
     * `> ''` is any parent: SQLite does not look up `IS NOT NULL` in the index and reads the table instead.
     */
    size: query('size')(
      Effect.map(
        Effect.flatMap(
          // whole-table-read: it counts all runs, from the smallest index and not from the rows.
          sql`SELECT (SELECT COUNT(*) FROM runs) AS runs, (SELECT COUNT(*) FROM runs WHERE state IN ${sql.in(RunStates.terminal)})
              - (SELECT COUNT(*) FROM runs WHERE parent_run_id > '' AND +state IN ${sql.in(RunStates.terminal)}) AS settled`,
          decodeSize,
        ),
        ([row]) => row,
      ),
    ),

    /** Deletes one run and everything journaled for it. */
    deleteRun: (runId: string) =>
      atomically(
        'deleteRun',
        Effect.forEach(
          [
            sql`DELETE FROM run_activities WHERE run_id = ${runId}`,
            sql`DELETE FROM run_signals WHERE run_id = ${runId}`,
            sql`DELETE FROM run_latched_events WHERE run_id = ${runId}`,
            sql`DELETE FROM run_events WHERE run_id = ${runId}`,
            sql`DELETE FROM run_waits WHERE run_id = ${runId}`,
            sql`DELETE FROM run_records WHERE run_id = ${runId}`,
            sql`DELETE FROM run_cold_steps WHERE run_id = ${runId}`,
            sql`DELETE FROM runs WHERE run_id = ${runId}`,
          ],
          statement => statement,
          { discard: true },
        ),
      ),

    records: (runId: string) =>
      query('records')(
        Effect.flatMap(
          sql`SELECT name, at, ${sql.literal(wholeRecord)} AS data FROM run_records WHERE run_id = ${runId} ORDER BY rowid LIMIT 10000`,
          decodeRecords,
        ),
      ),

    runEvents: (runId: string) =>
      query('runEvents')(Effect.flatMap(sql`SELECT seq, run_id, at, body FROM run_events WHERE run_id = ${runId} ORDER BY seq LIMIT 10000`, decodeEvents)),

    runWaits: (runId: string) =>
      query('runWaits')(
        Effect.flatMap(
          sql`SELECT run_id, key, kind, due_at, event, created_at, settled_at FROM run_waits WHERE run_id = ${runId} ORDER BY created_at, key`,
          decodeWaitHistory,
        ),
      ),

    runSignals: (runId: string) =>
      query('runSignals')(
        Effect.flatMap(
          sql`SELECT signal_id, kind, payload, received_at, consumed_at FROM run_signals WHERE run_id = ${runId} ORDER BY received_at, signal_id`,
          decodeSignalHistory,
        ),
      ),

    /** The approval answers of one run: the recorded decision a late answer reads back. */
    answerSignals: (runId: string) =>
      query('answerSignals')(
        Effect.flatMap(
          sql`SELECT signal_id, kind, payload, received_at, consumed_at FROM run_signals WHERE run_id = ${runId} AND kind IN ('approve', 'reject') ORDER BY received_at, signal_id`,
          decodeSignalHistory,
        ),
      ),

    consumeSignal: (options: { readonly runId: string; readonly epoch: number; readonly signalId: string }) =>
      query('consumeSignal')(
        Effect.flatMap(
          now,
          at => sql`UPDATE run_signals SET consumed_at = ${at} WHERE run_id = ${options.runId} AND signal_id = ${options.signalId}
              AND (SELECT epoch FROM runs WHERE run_id = ${options.runId}) = ${options.epoch} RETURNING signal_id`,
        ),
      ).pipe(Effect.flatMap(fenced(options.runId, options.epoch))),
  }
})

export type Journal = Effect.Success<ReturnType<typeof makeJournal>>
