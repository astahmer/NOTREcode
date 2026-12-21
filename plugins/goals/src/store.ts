import type { Migration } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { DoneCondition, Goal, type GoalEvent, GoalEvent as GoalEventSchema, GoalVerdict, GoalsStorageFailure, SelfHeal } from './contracts.ts'

/**
 * One row per goal and an append-only history. DSH kept goals in its session event log; here they are this plugin's own
 * SQLite tables, so any entry point that provides a `SqlClient` (Node, Bun, a Durable Object) resumes them after a restart.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-goals',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE goals (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            objective TEXT NOT NULL,
            phase TEXT NOT NULL,
            revision INTEGER NOT NULL,
            rounds INTEGER NOT NULL,
            max_rounds INTEGER NOT NULL,
            idle_rounds INTEGER NOT NULL,
            block_reports INTEGER NOT NULL,
            reason_code TEXT,
            reason_message TEXT,
            evidence TEXT,
            trigger_id TEXT NOT NULL,
            budget_id TEXT,
            owner TEXT NOT NULL,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            last_run_id TEXT,
            round_run_id TEXT,
            fingerprint TEXT,
            block_round INTEGER
          )`,
          sql`CREATE INDEX goals_by_thread ON goals (thread_id, created_at DESC)`,
          sql`CREATE TABLE goal_events (
            goal_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            at INTEGER NOT NULL,
            kind TEXT NOT NULL,
            by TEXT NOT NULL,
            detail TEXT NOT NULL,
            PRIMARY KEY (goal_id, seq)
          )`,
        ]),
      ),
    ),
  },
  {
    // Nullable, so every goal created before keeps decoding as a prose goal its agent declares done.
    id: '002-goal-done-when',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE goals ADD COLUMN done_when TEXT`,
          sql`ALTER TABLE goals ADD COLUMN node TEXT`,
          sql`ALTER TABLE goals ADD COLUMN verdict TEXT`,
          sql`ALTER TABLE goals ADD COLUMN judge_memo TEXT`,
          sql`ALTER TABLE goals ADD COLUMN claim_round INTEGER`,
        ]),
      ),
    ),
  },
  {
    // Nullable: a goal without Approval or Event waits holds no plan.
    id: '003-goal-plan',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE goals ADD COLUMN plan_id TEXT`)),
  },
  {
    // Nullable: a goal that did not opt in to a judge's second opinion.
    id: '004-goal-self-heal',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE goals ADD COLUMN self_heal TEXT`)),
  },
  {
    // Nullable: the judge's last second opinion on red checks, so an unchanged red is not asked about twice.
    id: '005-goal-opinion-memo',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE goals ADD COLUMN opinion_memo TEXT`)),
  },
  {
    // Zero for every goal before: none was disputed.
    id: '006-goal-disputes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE goals ADD COLUMN disputes INTEGER NOT NULL DEFAULT 0`)),
  },
]

const Row = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.String,
  objective: Schema.String,
  phase: Schema.String,
  revision: Schema.Number,
  rounds: Schema.Number,
  max_rounds: Schema.Number,
  idle_rounds: Schema.Number,
  block_reports: Schema.Number,
  reason_code: Schema.NullOr(Schema.String),
  reason_message: Schema.NullOr(Schema.String),
  evidence: Schema.NullOr(Schema.String),
  trigger_id: Schema.String,
  budget_id: Schema.NullOr(Schema.String),
  owner: Schema.String,
  created_by: Schema.String,
  created_at: Schema.Number,
  updated_at: Schema.Number,
  last_run_id: Schema.NullOr(Schema.String),
  round_run_id: Schema.NullOr(Schema.String),
  fingerprint: Schema.NullOr(Schema.String),
  block_round: Schema.NullOr(Schema.Number),
  done_when: Schema.NullOr(Schema.String),
  node: Schema.NullOr(Schema.String),
  verdict: Schema.NullOr(Schema.String),
  judge_memo: Schema.NullOr(Schema.String),
  claim_round: Schema.NullOr(Schema.Number),
  plan_id: Schema.NullOr(Schema.String),
  self_heal: Schema.NullOr(Schema.String),
  opinion_memo: Schema.NullOr(Schema.String),
  disputes: Schema.Number,
})
type Row = typeof Row.Type

/**
 * A judge's last answer for one exact question: the criteria, the evidence the engine built and the model. The same key
 * reads the stored answer instead of asking again, so a replay never flips and an unchanged goal never pays twice.
 */
export const JudgeMemo = Schema.Struct({ key: Schema.String, verdict: Schema.Literals(['pass', 'fail']), reason: Schema.String })
export type JudgeMemo = typeof JudgeMemo.Type

const DoneWhenJson = Schema.fromJsonString(Schema.Array(DoneCondition))
const VerdictJson = Schema.fromJsonString(GoalVerdict)
const JudgeMemoJson = Schema.fromJsonString(JudgeMemo)
const SelfHealJson = Schema.fromJsonString(SelfHeal)
const encodeDoneWhen = Schema.encodeSync(DoneWhenJson)
const encodeVerdict = Schema.encodeSync(VerdictJson)
const encodeJudgeMemo = Schema.encodeSync(JudgeMemoJson)
const encodeSelfHeal = Schema.encodeSync(SelfHealJson)

/** A JSON column: null stays null, text decodes through its schema. */
const decodeColumn = <A>(schema: Schema.Codec<A, string>, text: string | null) =>
  text === null ? Effect.succeed(null) : Schema.decodeUnknownEffect(schema)(text)

/** A goal plus the bookkeeping only the continuation needs (never shown to callers). */
export interface StoredGoal {
  readonly goal: Goal
  /** The last turn `goals.continue` accounted, so a duplicate fire for it changes nothing. */
  readonly lastRunId: string | null
  /** The turn the last round started, so only rounds count toward a stall. */
  readonly roundRunId: string | null
  /** What the last round produced (`goals.progress`), compared with the next one. */
  readonly fingerprint: string | null
  /** The round of the agent's last block report, so reports count once per round and only consecutively. */
  readonly blockRound: number | null
  /** The judge's last answer, reused while its question is unchanged. */
  readonly judgeMemo: JudgeMemo | null
  /** The judge's last second opinion on red checks (self-heal), reused while its evidence is unchanged. */
  readonly opinionMemo: JudgeMemo | null
  /** Probes in a row a self-healing goal's judge called the work done beside a failing condition. */
  readonly disputes: number
  /** The round in which an agent's `goals.complete` was last refused by the goal's conditions: that round counts as idle. */
  readonly claimRound: number | null
}

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
/** Stored rows go through the contract, so a hand-edited row cannot enter the state machine. */
const decodeGoal = Schema.decodeUnknownEffect(Goal)
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(GoalEventSchema))
const decodeLastRounds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ goal_id: Schema.String, at: Schema.Number })))

const storageFailure = (cause: { readonly message: string }) =>
  new GoalsStorageFailure({
    message: `the goals could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry; the stored goals are unchanged.',
  })

const toStored = Effect.fn('goal decode')(function* (row: Row) {
  const doneWhen = yield* decodeColumn(DoneWhenJson, row.done_when)
  const verdict = yield* decodeColumn(VerdictJson, row.verdict)
  const judgeMemo = yield* decodeColumn(JudgeMemoJson, row.judge_memo)
  const selfHeal = yield* decodeColumn(SelfHealJson, row.self_heal)
  const opinionMemo = yield* decodeColumn(JudgeMemoJson, row.opinion_memo)
  const goal = yield* decodeGoal({
    id: row.id,
    threadId: row.thread_id,
    objective: row.objective,
    phase: row.phase,
    revision: row.revision,
    rounds: row.rounds,
    maxRounds: row.max_rounds,
    idleRounds: row.idle_rounds,
    blockReports: row.block_reports,
    reason: row.reason_code === null ? null : { code: row.reason_code, message: row.reason_message ?? '' },
    evidence: row.evidence,
    triggerId: row.trigger_id,
    budgetId: row.budget_id,
    owner: row.owner,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(doneWhen === null ? {} : { doneWhen }),
    ...(row.node === null ? {} : { node: row.node }),
    ...(verdict === null ? {} : { verdict }),
    ...(row.plan_id === null ? {} : { planId: row.plan_id }),
    ...(selfHeal === null ? {} : { selfHeal }),
  })

  return {
    goal,
    lastRunId: row.last_run_id,
    roundRunId: row.round_run_id,
    fingerprint: row.fingerprint,
    blockRound: row.block_round,
    judgeMemo,
    opinionMemo,
    disputes: row.disputes,
    claimRound: row.claim_round,
  } satisfies StoredGoal
})

/** The history lines that mark a goal taking a step: the brief measures a stall from the newest of them. */
const roundEvents = ['created', 'round', 'resumed', 'extended'] as const

export const makeStore = (sql: SqlClient.SqlClient) => {
  const read = (rows: Effect.Effect<ReadonlyArray<unknown>, unknown>) =>
    rows.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(decoded => Effect.forEach(decoded, toStored)),
      Effect.mapError(error => storageFailure({ message: error instanceof Error ? error.message : String(error) })),
    )

  const byId = (id: string) => Effect.map(read(sql`SELECT * FROM goals WHERE id = ${id}`), rows => Option.fromUndefinedOr(rows[0]))

  /**
   * The goals whose id starts with `prefix`, newest first: what a command resolves a copied prefix against. The range
   * holds even for a prefix carrying `%` or `_`, which `LIKE` would widen.
   */
  const matching = (prefix: string) =>
    Effect.map(read(sql`SELECT * FROM goals WHERE id >= ${prefix} AND id < ${`${prefix}\uffff`} ORDER BY created_at DESC, rowid DESC LIMIT 10`), rows =>
      rows.map(row => row.goal.id),
    )

  /** The newest goal of a thread, open or not: what the thread header shows. */
  const latest = (threadId: string) =>
    Effect.map(read(sql`SELECT * FROM goals WHERE thread_id = ${threadId} ORDER BY created_at DESC, rowid DESC LIMIT 1`), rows =>
      Option.fromUndefinedOr(rows[0]),
    )

  const list = (filter: { readonly threadId?: string | undefined; readonly phase?: string | undefined; readonly limit: number }) =>
    Effect.map(
      read(
        sql`SELECT * FROM goals WHERE ${sql.and([
          ...(filter.threadId === undefined ? [] : [sql`thread_id = ${filter.threadId}`]),
          ...(filter.phase === undefined ? [] : [sql`phase = ${filter.phase}`]),
          sql`1 = 1`,
        ])} ORDER BY created_at DESC, rowid DESC LIMIT ${filter.limit}`,
      ),
      rows => rows.map(row => row.goal),
    )

  /**
   * The open goals (active or paused) of these threads, newest first: one per thread, since a thread holds one open goal.
   * The brief reads its own thread's goal and every delegated thread's in one query rather than one query per child.
   */
  const open = (threadIds: ReadonlyArray<string>) =>
    threadIds.length === 0
      ? Effect.succeed<ReadonlyArray<Goal>>([])
      : Effect.map(
          read(
            sql`SELECT * FROM goals WHERE ${sql.in('thread_id', threadIds)} AND phase IN ('active', 'paused')
              ORDER BY created_at DESC, rowid DESC LIMIT ${threadIds.length * 2}`,
          ),
          rows => rows.map(row => row.goal),
        )

  /** The newest round each goal took (`created`, `round`, `resumed`, `extended`): how long the brief says it stood still. */
  const lastRound = (goalIds: ReadonlyArray<string>) =>
    goalIds.length === 0
      ? Effect.succeed(new Map<string, number>())
      : sql`SELECT goal_id, MAX(at) AS at FROM goal_events WHERE ${sql.in('goal_id', goalIds)}
          AND ${sql.in('kind', [...roundEvents])} GROUP BY goal_id`.pipe(
          Effect.flatMap(decodeLastRounds),
          Effect.map(rows => new Map(rows.map(row => [row.goal_id, row.at] as const))),
          Effect.mapError(error => storageFailure({ message: error instanceof Error ? error.message : String(error) })),
        )

  const put = (stored: StoredGoal) => {
    const goal = stored.goal
    return sql`INSERT INTO goals (id, thread_id, objective, phase, revision, rounds, max_rounds, idle_rounds, block_reports,
        reason_code, reason_message, evidence, trigger_id, budget_id, owner, created_by, created_at, updated_at,
        last_run_id, round_run_id, fingerprint, block_round, done_when, node, verdict, judge_memo, claim_round, plan_id, self_heal, opinion_memo, disputes)
      VALUES (${goal.id}, ${goal.threadId}, ${goal.objective}, ${goal.phase}, ${goal.revision}, ${goal.rounds}, ${goal.maxRounds},
        ${goal.idleRounds}, ${goal.blockReports}, ${goal.reason?.code ?? null}, ${goal.reason?.message ?? null}, ${goal.evidence},
        ${goal.triggerId}, ${goal.budgetId}, ${goal.owner}, ${goal.createdBy}, ${goal.createdAt}, ${goal.updatedAt},
        ${stored.lastRunId}, ${stored.roundRunId}, ${stored.fingerprint}, ${stored.blockRound},
        ${goal.doneWhen === undefined ? null : encodeDoneWhen(goal.doneWhen)}, ${goal.node ?? null},
        ${goal.verdict === undefined ? null : encodeVerdict(goal.verdict)},
        ${stored.judgeMemo === null ? null : encodeJudgeMemo(stored.judgeMemo)}, ${stored.claimRound}, ${goal.planId ?? null},
        ${goal.selfHeal === undefined ? null : encodeSelfHeal(goal.selfHeal)},
        ${stored.opinionMemo === null ? null : encodeJudgeMemo(stored.opinionMemo)}, ${stored.disputes})
      ON CONFLICT (id) DO UPDATE SET
        objective = excluded.objective, phase = excluded.phase, revision = excluded.revision, rounds = excluded.rounds,
        max_rounds = excluded.max_rounds, idle_rounds = excluded.idle_rounds, block_reports = excluded.block_reports,
        reason_code = excluded.reason_code, reason_message = excluded.reason_message, evidence = excluded.evidence,
        budget_id = excluded.budget_id, updated_at = excluded.updated_at, last_run_id = excluded.last_run_id,
        round_run_id = excluded.round_run_id, fingerprint = excluded.fingerprint, block_round = excluded.block_round,
        done_when = excluded.done_when, node = excluded.node, verdict = excluded.verdict, judge_memo = excluded.judge_memo,
        claim_round = excluded.claim_round, plan_id = excluded.plan_id, self_heal = excluded.self_heal,
        opinion_memo = excluded.opinion_memo, disputes = excluded.disputes`
  }

  /** The goal row and its history line commit together: a change is never recorded without its reason, nor the reverse. */
  const save = (stored: StoredGoal, event: Omit<GoalEvent, 'seq'>) =>
    Effect.gen(function* () {
      yield* put(stored)
      yield* sql`INSERT INTO goal_events (goal_id, seq, at, kind, by, detail)
        VALUES (${stored.goal.id}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM goal_events WHERE goal_id = ${stored.goal.id}),
          ${event.at}, ${event.kind}, ${event.by}, ${event.detail})`
    }).pipe(sql.withTransaction, Effect.asVoid, Effect.mapError(storageFailure))

  const events = (goalId: string, limit: number) =>
    sql`SELECT seq, at, kind, by, detail FROM goal_events WHERE goal_id = ${goalId} ORDER BY seq DESC LIMIT ${limit}`.pipe(
      Effect.flatMap(decodeEvents),
      Effect.map(rows => [...rows].reverse()),
      Effect.mapError(storageFailure),
    )

  return { byId, latest, list, matching, open, lastRound, save, events }
}

export type Store = ReturnType<typeof makeStore>
