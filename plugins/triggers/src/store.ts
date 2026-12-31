import { RateLimit, MissedPolicy, TriggerAction, TriggerSource, WhereClause } from '@notrecode/runtime-contracts/trigger-spec'
import { ParticipantSchema } from '@notrecode/kernel/delegation'
import type { Migration } from '@notrecode/storage'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Fire, FireOutcome, SourceEvent, type Trigger, TriggerOrigin, TriggersStorageFailure, wakeThreadOf } from './contracts.ts'
import type { Json } from './template.ts'

const statements = (...texts: ReadonlyArray<string>): Migration['run'] =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.forEach(texts, text => sql.unsafe(text), { discard: true }))

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-triggers',
    run: statements(
      `CREATE TABLE triggers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        conditions TEXT NOT NULL,
        action TEXT NOT NULL,
        dedup_key TEXT,
        rate_limit TEXT NOT NULL,
        once INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        origin TEXT NOT NULL,
        file TEXT,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        summary TEXT NOT NULL,
        cursor TEXT,
        fires INTEGER NOT NULL DEFAULT 0,
        last_fired_at INTEGER,
        wake_thread TEXT
      )`,
      `CREATE INDEX triggers_enabled ON triggers (enabled, created_at)`,
      `CREATE INDEX triggers_wake_thread ON triggers (wake_thread)`,
      `CREATE TABLE trigger_fires (
        id TEXT PRIMARY KEY,
        trigger_id TEXT NOT NULL,
        trigger_name TEXT NOT NULL,
        at INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        reason TEXT NOT NULL,
        dedup_key TEXT,
        event TEXT NOT NULL,
        result TEXT,
        depth INTEGER NOT NULL
      )`,
      `CREATE INDEX trigger_fires_trigger ON trigger_fires (trigger_id, at)`,
      `CREATE INDEX trigger_fires_at ON trigger_fires (at)`,
      // At-least-once delivery collapses here: one live fire per (trigger, key); a failed fire frees the key for a retry.
      `CREATE UNIQUE INDEX trigger_fires_dedup ON trigger_fires (trigger_id, dedup_key) WHERE dedup_key IS NOT NULL AND outcome IN ('firing', 'fired')`,
      `CREATE TABLE trigger_produced (
        subject TEXT PRIMARY KEY,
        trigger_id TEXT NOT NULL,
        fire_id TEXT NOT NULL,
        depth INTEGER NOT NULL,
        at INTEGER NOT NULL
      ) WITHOUT ROWID`,
    ),
  },
  {
    id: '002-triggers-creator',
    run: statements(`ALTER TABLE triggers ADD COLUMN creator TEXT`),
  },
  {
    id: '003-trigger-steps',
    run: statements(
      // One row per finished step of one firing, keyed by that firing and the step's index: a retry of the same firing
      // reuses what succeeded and resumes at the first step that did not.
      `CREATE TABLE trigger_steps (
        fire_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        output TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (fire_id, step_index)
      ) WITHOUT ROWID`,
    ),
  },
  {
    id: '004-trigger-missed',
    run: statements(`ALTER TABLE triggers ADD COLUMN on_missed TEXT NOT NULL DEFAULT 'latest'`),
  },
  // Goals named their trigger from an objective clipped on a space (2026-12-21): a name `Trigger` refuses broke triggers.list.
  {
    // migration-guard-allow: triggers holds one row per configured trigger, so trimming them in one statement stays small
    id: '005-trigger-names-trimmed',
    run: statements(`UPDATE triggers SET name = trim(name, ' ' || char(9, 10, 13)) WHERE name <> trim(name, ' ' || char(9, 10, 13))`),
  },
  {
    // Each fire with a dedup key looks for an attempt that did not go through; without this it read every fire of its trigger.
    // migration-guard-allow: building it over the 8,578 fires of a busy installation takes 3 to 5 ms in memory (2026-12-24), once
    id: '006-trigger-fires-retry',
    run: statements(
      `CREATE INDEX trigger_fires_retry ON trigger_fires (trigger_id, dedup_key) WHERE dedup_key IS NOT NULL AND outcome IN ('failed', 'skipped')`,
    ),
  },
  {
    // A server start looks for the fires a stop interrupted; without this it read every fire ever kept to find none or a few.
    // migration-guard-allow: it reads the fires table once, as each server start did before it, and holds only the fires going on
    id: '007-trigger-fires-going',
    run: statements(`CREATE INDEX trigger_fires_going ON trigger_fires (id) WHERE outcome = 'firing'`),
  },
  {
    // A server start lists the triggers that came from a file; without this it read every trigger ever kept (6,671 for 2).
    // migration-guard-allow: it reads the triggers table once, as each server start did before it
    id: '008-triggers-origin',
    run: statements(`CREATE INDEX triggers_origin ON triggers (origin, created_at)`),
  },
  {
    // `triggers.list` returns every repeating trigger that is off; without this it read every wake that ever fired to find them.
    // migration-guard-allow: it reads the triggers table once, and holds only the repeating triggers that are off
    id: '009-triggers-off-repeating',
    run: statements(`CREATE INDEX triggers_off_repeating ON triggers (created_at) WHERE enabled = 0 AND once = 0`),
  },
  {
    id: '010-triggers-off-by',
    run: statements(`ALTER TABLE triggers ADD COLUMN off_by TEXT`),
  },
  {
    // The wakes a restored thread offers back are found without reading the ones that fired.
    // migration-guard-allow: triggers holds one row per configured trigger, and only those archiving turned off are indexed
    id: '011-triggers-off-archived',
    run: statements(`CREATE INDEX triggers_off_archived ON triggers (wake_thread) WHERE off_by = 'archive'`),
  },
  {
    // The supervisor asks every 5 seconds which triggers are on and which changed: 86 whole rows, 62 KB, on 25 Dec.
    // migration-guard-allow: it reads the triggers table once, and holds only the triggers that are on
    id: '012-triggers-on-versions',
    run: statements(`CREATE INDEX triggers_on_versions ON triggers (created_at, id, updated_at) WHERE enabled = 1`),
  },
]

const json = <A, I>(schema: Schema.Codec<A, I>) => Schema.fromJsonString(Schema.toCodecJson(schema))

const decodeVersions = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String, updated_at: Schema.Number })))

const TriggerRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  source: json(TriggerSource),
  conditions: json(Schema.Array(WhereClause)),
  action: json(TriggerAction),
  dedup_key: Schema.NullOr(Schema.String),
  rate_limit: json(RateLimit),
  on_missed: MissedPolicy,
  once: Schema.Number,
  enabled: Schema.Number,
  off_by: Schema.NullOr(Schema.Literal('archive')),
  origin: TriggerOrigin,
  file: Schema.NullOr(Schema.String),
  created_by: Schema.String,
  creator: Schema.NullOr(json(ParticipantSchema)),
  created_at: Schema.Number,
  updated_at: Schema.Number,
  summary: Schema.String,
  cursor: Schema.NullOr(Schema.fromJsonString(Schema.Json)),
  fires: Schema.Number,
  last_fired_at: Schema.NullOr(Schema.Number),
})
type TriggerRow = typeof TriggerRow.Type

const FireRow = Schema.Struct({
  id: Schema.String,
  trigger_id: Schema.String,
  trigger_name: Schema.String,
  at: Schema.Number,
  outcome: FireOutcome,
  reason: Schema.String,
  dedup_key: Schema.NullOr(Schema.String),
  event: json(SourceEvent),
  result: Schema.NullOr(Schema.fromJsonString(Schema.Json)),
  depth: Schema.Number,
})

const StepRow = Schema.Struct({
  step_index: Schema.Number,
  outcome: Schema.Literals(['succeeded', 'failed']),
  attempt: Schema.Number,
  output: Schema.fromJsonString(Schema.Json),
})

/** One step of one firing, as the journal keeps it: what it returned and which attempt returned it. */
export type JournaledStep = {
  readonly index: number
  readonly outcome: 'succeeded' | 'failed'
  readonly attempt: number
  readonly output: Json
}

const ResumeRow = Schema.Struct({ fire_id: Schema.String, attempt: Schema.Number })

const decodeSteps = Schema.decodeUnknownEffect(Schema.Array(StepRow))
const decodeResume = Schema.decodeUnknownEffect(Schema.Array(ResumeRow))
const decodeTriggers = Schema.decodeUnknownEffect(Schema.Array(TriggerRow))
const decodeFires = Schema.decodeUnknownEffect(Schema.Array(FireRow))
const decodeCounts = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.Number })))
const decodeProduced = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ trigger_id: Schema.String, depth: Schema.Number })))
const encodeSource = Schema.encodeEffect(json(TriggerSource))
const encodeConditions = Schema.encodeEffect(json(Schema.Array(WhereClause)))
const encodeAction = Schema.encodeEffect(json(TriggerAction))
const encodeRate = Schema.encodeEffect(json(RateLimit))
const encodeEvent = Schema.encodeEffect(json(SourceEvent))
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json))
const encodeParticipant = Schema.encodeEffect(json(ParticipantSchema))

const toTrigger = (row: TriggerRow): Trigger => {
  const trigger: Trigger = {
    id: row.id,
    name: row.name,
    source: row.source,
    where: row.conditions,
    action: row.action,
    dedupKey: row.dedup_key,
    rateLimit: row.rate_limit,
    onMissed: row.on_missed,
    once: row.once === 1,
    enabled: row.enabled === 1,
    origin: row.origin,
    file: row.file,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    summary: row.summary,
    fires: row.fires,
    lastFiredAt: row.last_fired_at,
  }
  return {
    ...trigger,
    ...(row.off_by === null ? {} : { offBy: row.off_by }),
    ...(row.creator === null ? {} : { creator: row.creator }),
  }
}

const toFire = (row: typeof FireRow.Type): Fire => ({
  id: row.id,
  triggerId: row.trigger_id,
  triggerName: row.trigger_name,
  at: row.at,
  outcome: row.outcome,
  reason: row.reason,
  dedupKey: row.dedup_key,
  event: row.event,
  result: row.result,
  depth: row.depth,
})

export interface StoredTrigger {
  readonly trigger: Trigger
  readonly cursor: Json | null
}

/** Trigger definitions, their source cursors, the fire history and the subjects fires produced (loop protection). */
export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const now = Clock.currentTimeMillis
  const failure = (operation: string) => (cause: unknown) =>
    new TriggersStorageFailure({
      message: `triggers ${operation} failed: ${String(cause)}`,
      hint: 'Check the installation database (notre status) and retry; the trigger tables are migrated at startup.',
    })
  const query =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, TriggersStorageFailure, R> =>
      Effect.mapError(effect, failure(operation))

  const getRow = (id: string) =>
    query('get')(Effect.map(Effect.flatMap(sql`SELECT * FROM triggers WHERE id = ${id}`, decodeTriggers), rows => Option.fromUndefinedOr(rows[0])))

  return {
    get: (id: string) =>
      Effect.map(
        getRow(id),
        Option.map(row => ({ trigger: toTrigger(row), cursor: row.cursor }) satisfies StoredTrigger),
      ),

    /** The triggers that are on, newest first, with when each last changed: what the supervisor compares, from one index. */
    versions: query('versions')(
      Effect.flatMap(
        sql`SELECT id, updated_at FROM triggers INDEXED BY triggers_on_versions WHERE enabled = 1 ORDER BY created_at DESC LIMIT 1000`,
        decodeVersions,
      ),
    ),

    list: (filter: {
      readonly enabled?: boolean | undefined
      readonly threadId?: string | undefined
      readonly wakes?: true | undefined
      readonly origin?: 'api' | 'file' | undefined
    }) =>
      query('list')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT * FROM triggers WHERE ${sql.and([
              ...(filter.enabled === undefined ? [] : [sql`enabled = ${filter.enabled ? 1 : 0}`]),
              ...(filter.threadId === undefined ? [] : [sql`wake_thread = ${filter.threadId}`]),
              ...(filter.wakes === undefined ? [] : [sql`wake_thread IS NOT NULL`]),
              ...(filter.origin === undefined ? [] : [sql`origin = ${filter.origin}`]),
            ])} ORDER BY created_at DESC, rowid DESC LIMIT 1000`,
            decodeTriggers,
          ),
          rows => rows.map(row => ({ trigger: toTrigger(row), cursor: row.cursor }) satisfies StoredTrigger),
        ),
      ),

    /**
     * What `triggers.list` shows: every trigger that is on or repeats, whatever its age, and the newest `spentLimit`
     * one-shots that are off. Those pile up (one per wake), so they alone are bounded, and the rest are found by index.
     * A one-shot that archiving its thread turned off is not spent: it is listed whatever its age.
     */
    listed: (filter: { readonly enabled?: boolean | undefined; readonly threadId?: string | undefined; readonly spentLimit: number }) => {
      // Each part names its index: without table statistics SQLite walks every wake that fired to find the few that repeat.
      const byThread = sql`triggers INDEXED BY triggers_wake_thread WHERE wake_thread = ${filter.threadId ?? null} AND`
      const byEnabled = filter.threadId === undefined ? sql`triggers INDEXED BY triggers_enabled WHERE` : byThread
      const byRepeating = filter.threadId === undefined ? sql`triggers INDEXED BY triggers_off_repeating WHERE` : byThread
      const ofThread = filter.threadId === undefined ? sql`` : sql` AND wake_thread = ${filter.threadId}`
      const on = sql`SELECT rowid FROM ${byEnabled} enabled = 1`
      const off = sql`SELECT rowid FROM ${byRepeating} enabled = 0 AND once = 0
        UNION ALL SELECT rowid FROM (SELECT rowid FROM ${byEnabled} enabled = 0 AND once = 1 AND off_by IS NULL
          ORDER BY created_at DESC, rowid DESC LIMIT ${filter.spentLimit})
        UNION ALL SELECT rowid FROM triggers INDEXED BY triggers_off_archived WHERE off_by = 'archive' AND once = 1${ofThread}`
      const wanted = filter.enabled === undefined ? sql`${on} UNION ALL ${off}` : filter.enabled ? on : off

      return query('listed')(
        Effect.map(Effect.flatMap(sql`SELECT * FROM triggers WHERE rowid IN (${wanted}) ORDER BY created_at DESC, rowid DESC`, decodeTriggers), rows =>
          rows.map(row => ({ trigger: toTrigger(row), cursor: row.cursor }) satisfies StoredTrigger),
        ),
      )
    },

    /** Inserts or replaces the definition; replacing keeps the counters and resets the cursor only when the source changed. */
    put: (trigger: Trigger) =>
      query('put')(
        Effect.gen(function* () {
          const source = yield* encodeSource(trigger.source)
          const conditions = yield* encodeConditions(trigger.where)
          const action = yield* encodeAction(trigger.action)
          const rate = yield* encodeRate(trigger.rateLimit)
          const creator = trigger.creator === undefined ? null : yield* encodeParticipant(trigger.creator)
          yield* sql`INSERT INTO triggers (id, name, source, conditions, action, dedup_key, rate_limit, on_missed, once, enabled, origin, file, created_by, creator, created_at, updated_at, summary, wake_thread)
            VALUES (${trigger.id}, ${trigger.name}, ${source}, ${conditions}, ${action}, ${trigger.dedupKey}, ${rate}, ${trigger.onMissed}, ${trigger.once ? 1 : 0}, ${trigger.enabled ? 1 : 0},
              ${trigger.origin}, ${trigger.file}, ${trigger.createdBy}, ${creator}, ${trigger.createdAt}, ${trigger.updatedAt}, ${trigger.summary}, ${wakeThreadOf(trigger.action)})
            ON CONFLICT (id) DO UPDATE SET name = excluded.name,
              cursor = CASE WHEN triggers.source = excluded.source THEN triggers.cursor ELSE NULL END,
              source = excluded.source, conditions = excluded.conditions, action = excluded.action, dedup_key = excluded.dedup_key,
              rate_limit = excluded.rate_limit, on_missed = excluded.on_missed, once = excluded.once, enabled = excluded.enabled,
              off_by = CASE WHEN excluded.enabled = 1 THEN NULL ELSE triggers.off_by END, origin = excluded.origin, file = excluded.file, creator = excluded.creator,
              updated_at = excluded.updated_at, summary = excluded.summary, wake_thread = excluded.wake_thread`
        }),
      ),

    setEnabled: (id: string, enabled: boolean) =>
      query('setEnabled')(Effect.flatMap(now, at => sql`UPDATE triggers SET enabled = ${enabled ? 1 : 0}, off_by = NULL, updated_at = ${at} WHERE id = ${id}`)),

    /** Turns off every wake of an archived thread and marks it. One from a file stays: the file says whether it is on. */
    archiveWakes: (threadId: string) =>
      query('archiveWakes')(
        Effect.flatMap(now, at =>
          Effect.map(
            sql`UPDATE triggers SET enabled = 0, off_by = 'archive', updated_at = ${at}
              WHERE wake_thread = ${threadId} AND enabled = 1 AND origin = 'api' RETURNING id`,
            rows => rows.length,
          ),
        ),
      ),

    /** The thread is restored: the wakes archiving turned off can be turned on again, which is a change for whoever lists them. */
    offerWakes: (threadId: string) =>
      query('offerWakes')(
        Effect.flatMap(now, at =>
          Effect.map(sql`UPDATE triggers SET updated_at = ${at} WHERE wake_thread = ${threadId} AND off_by = 'archive' RETURNING id`, rows => rows.length),
        ),
      ),

    /** Disables the trigger only while it is still the version the caller judged; false when it changed or is gone. */
    disableIfUnchanged: (input: { readonly id: string; readonly updatedAt: number }) =>
      query('disableIfUnchanged')(
        Effect.flatMap(now, at =>
          Effect.map(
            sql`UPDATE triggers SET enabled = 0, updated_at = ${at} WHERE id = ${input.id} AND updated_at = ${input.updatedAt} RETURNING id`,
            rows => rows.length > 0,
          ),
        ),
      ),

    remove: (id: string) => query('remove')(sql`DELETE FROM triggers WHERE id = ${id}`),

    saveCursor: (id: string, cursor: Json) =>
      query('saveCursor')(Effect.flatMap(encodeJson(cursor), text => sql`UPDATE triggers SET cursor = ${text} WHERE id = ${id}`)),

    /** Claims the dedup key by inserting the fire as `firing`; false when a live fire already holds the key. */
    begin: (fire: Fire) =>
      query('begin')(
        Effect.gen(function* () {
          const event = yield* encodeEvent(fire.event)
          const rows = yield* sql`INSERT OR IGNORE INTO trigger_fires (id, trigger_id, trigger_name, at, outcome, reason, dedup_key, event, result, depth)
            VALUES (${fire.id}, ${fire.triggerId}, ${fire.triggerName}, ${fire.at}, ${fire.outcome}, ${fire.reason}, ${fire.dedupKey}, ${event}, NULL, ${fire.depth})
            RETURNING id`

          return rows.length > 0
        }),
      ),

    /** Records a finished fire; a `fired` one bumps the trigger's counters in the same transaction. */
    settle: (fire: Fire) =>
      query('settle')(
        sql.withTransaction(
          Effect.gen(function* () {
            const event = yield* encodeEvent(fire.event)
            const result = fire.result === null ? null : yield* encodeJson(fire.result)
            yield* sql`INSERT INTO trigger_fires (id, trigger_id, trigger_name, at, outcome, reason, dedup_key, event, result, depth)
              VALUES (${fire.id}, ${fire.triggerId}, ${fire.triggerName}, ${fire.at}, ${fire.outcome}, ${fire.reason}, ${fire.dedupKey}, ${event}, ${result}, ${fire.depth})
              ON CONFLICT (id) DO UPDATE SET at = excluded.at, outcome = excluded.outcome, reason = excluded.reason, result = excluded.result`
            if (fire.outcome === 'fired') yield* sql`UPDATE triggers SET fires = fires + 1, last_fired_at = ${fire.at} WHERE id = ${fire.triggerId}`
          }),
        ),
      ),

    /** Fires left `firing` by a crash free their dedup key, so the event can fire again. */
    abandonFiring: query('abandonFiring')(
      sql`UPDATE trigger_fires SET outcome = 'failed', reason = 'interrupted: the process stopped while the action ran' WHERE outcome = 'firing'`,
    ),

    /**
     * The firing with this dedup key that did not go through, with the attempt its retry makes next: failed, or refused
     * by a guard (only a one-shot keeps its key on a refusal). The retry keeps its id, so one event is one row of history.
     */
    resumeFiring: (input: { readonly triggerId: string; readonly dedupKey: string }) =>
      query('resumeFiring')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT f.id AS fire_id, COALESCE(MAX(s.attempt), 0) AS attempt FROM trigger_fires f
              LEFT JOIN trigger_steps s ON s.fire_id = f.id
              WHERE f.trigger_id = ${input.triggerId} AND f.dedup_key = ${input.dedupKey} AND f.outcome IN ('failed', 'skipped')
              GROUP BY f.id ORDER BY f.at DESC LIMIT 1`,
            decodeResume,
          ),
          rows => Option.map(Option.fromUndefinedOr(rows[0]), row => ({ fireId: row.fire_id, attempt: row.attempt + 1 })),
        ),
      ),

    /** Whether a fire with this dedup key went through. */
    hasFired: (input: { readonly triggerId: string; readonly dedupKey: string }) =>
      query('hasFired')(
        Effect.map(
          sql`SELECT 1 FROM trigger_fires WHERE trigger_id = ${input.triggerId} AND dedup_key = ${input.dedupKey} AND outcome = 'fired' LIMIT 1`,
          rows => rows.length > 0,
        ),
      ),

    /** Takes a failed or refused fire back to `firing` for its retry; false when another writer resumed it first. */
    reclaim: (input: { readonly fireId: string; readonly reason: string }) =>
      query('reclaim')(
        Effect.map(
          sql`UPDATE trigger_fires SET outcome = 'firing', reason = ${input.reason} WHERE id = ${input.fireId} AND outcome IN ('failed', 'skipped') RETURNING id`,
          rows => rows.length > 0,
        ),
      ),

    /** The steps one firing already finished, by index: a retry skips a success and resumes at the first unfinished step. */
    steps: (fireId: string) =>
      query('steps')(
        Effect.map(
          Effect.flatMap(sql`SELECT step_index, outcome, attempt, output FROM trigger_steps WHERE fire_id = ${fireId} ORDER BY step_index`, decodeSteps),
          rows => rows.map(row => ({ index: row.step_index, outcome: row.outcome, attempt: row.attempt, output: row.output }) satisfies JournaledStep),
        ),
      ),

    /** Journals one step of one firing: its outcome, the attempt that produced it and what it returned. */
    recordStep: (step: { readonly fireId: string } & JournaledStep) =>
      query('recordStep')(
        Effect.gen(function* () {
          const output = yield* encodeJson(step.output)
          yield* Effect.flatMap(
            now,
            at =>
              sql`INSERT INTO trigger_steps (fire_id, step_index, outcome, attempt, output, at)
                VALUES (${step.fireId}, ${step.index}, ${step.outcome}, ${step.attempt}, ${output}, ${at})
                ON CONFLICT (fire_id, step_index) DO UPDATE SET outcome = excluded.outcome, attempt = excluded.attempt, output = excluded.output, at = excluded.at`,
          )
        }),
      ),

    firedSince: (id: string, since: number) =>
      query('firedSince')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT COUNT(*) AS count FROM trigger_fires WHERE trigger_id = ${id} AND outcome IN ('firing', 'fired') AND at > ${since}`,
            decodeCounts,
          ),
          rows => rows[0]?.count ?? 0,
        ),
      ),

    history: (filter: {
      readonly id?: string | undefined
      readonly threadId?: string | undefined
      readonly outcomes?: ReadonlyArray<string> | undefined
      readonly limit: number
    }) =>
      query('history')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT * FROM trigger_fires WHERE ${sql.and([
              ...(filter.id === undefined ? [] : [sql`trigger_id = ${filter.id}`]),
              ...(filter.threadId === undefined ? [] : [sql`trigger_id IN (SELECT id FROM triggers WHERE wake_thread = ${filter.threadId})`]),
              ...(filter.outcomes === undefined ? [] : [sql.in('outcome', filter.outcomes)]),
            ])} ORDER BY at DESC, rowid DESC LIMIT ${filter.limit}`,
            decodeFires,
          ),
          rows => rows.map(toFire),
        ),
      ),

    produced: (subject: string) =>
      query('produced')(
        Effect.map(Effect.flatMap(sql`SELECT trigger_id, depth FROM trigger_produced WHERE subject = ${subject}`, decodeProduced), rows =>
          Option.fromUndefinedOr(rows[0]),
        ),
      ),

    recordProduced: (entry: { readonly subject: string; readonly triggerId: string; readonly fireId: string; readonly depth: number }) =>
      query('recordProduced')(
        Effect.flatMap(
          now,
          at =>
            sql`INSERT OR REPLACE INTO trigger_produced (subject, trigger_id, fire_id, depth, at) VALUES (${entry.subject}, ${entry.triggerId}, ${entry.fireId}, ${entry.depth}, ${at})`,
        ),
      ),
  }
})

export type Store = Effect.Success<typeof makeStore>
