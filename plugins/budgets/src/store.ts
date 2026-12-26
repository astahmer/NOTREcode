import type { UsageCorrection } from '@notrecode/runtime-contracts/usage'
import { type Migration, migrate } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Budget, BudgetsStorageFailure, type HeldRun } from './contracts.ts'

/**
 * The budgets plugin's own tables. `budget_spend` is a projection of `usage.record` facts with the attribution a budget
 * needs (run tree, trigger, project, agent); the usage store stays the source of truth for usage reports.
 */
const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-budgets',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`CREATE TABLE budget_definitions (id TEXT PRIMARY KEY, budget TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
          sql`CREATE TABLE budget_spend (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            at INTEGER NOT NULL,
            run_id TEXT,
            root_run TEXT,
            trigger_id TEXT,
            project TEXT,
            thread TEXT,
            participant TEXT NOT NULL,
            agent TEXT,
            model TEXT NOT NULL,
            cost_micros INTEGER NOT NULL,
            tokens INTEGER NOT NULL
          )`,
          sql`CREATE INDEX budget_spend_at ON budget_spend (at)`,
          sql`CREATE INDEX budget_spend_root ON budget_spend (root_run, at)`,
          sql`CREATE INDEX budget_spend_thread ON budget_spend (thread, at)`,
          sql`CREATE INDEX budget_spend_trigger ON budget_spend (trigger_id, at)`,
          sql`CREATE TABLE budget_runs (run_id TEXT PRIMARY KEY, root_run TEXT NOT NULL, parent_run TEXT, trigger_id TEXT, created_at INTEGER NOT NULL)`,
          sql`CREATE INDEX budget_runs_root ON budget_runs (root_run)`,
          sql`CREATE TABLE budget_alerts (budget_id TEXT NOT NULL, subject TEXT NOT NULL, window_start INTEGER NOT NULL, level TEXT NOT NULL, at INTEGER NOT NULL,
            PRIMARY KEY (budget_id, subject, window_start, level))`,
          sql`CREATE TABLE budget_holds (run_id TEXT NOT NULL, budget_id TEXT NOT NULL, subject TEXT NOT NULL, mode TEXT NOT NULL, reason TEXT NOT NULL,
            at INTEGER NOT NULL, released_at INTEGER, PRIMARY KEY (run_id, budget_id))`,
          sql`CREATE TABLE budget_overrides (budget_id TEXT NOT NULL, subject TEXT NOT NULL, remaining INTEGER NOT NULL, PRIMARY KEY (budget_id, subject))`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    id: '002-run-overrides',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE budget_run_overrides (budget_id TEXT NOT NULL, root_run TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (budget_id, root_run)) WITHOUT ROWID`,
      ),
    ),
  },
  {
    id: '003-quota-baselines',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE budget_quota_baselines (
          budget_id TEXT NOT NULL,
          from_at INTEGER NOT NULL,
          window_id TEXT NOT NULL,
          used_at_start INTEGER NOT NULL,
          resets_at INTEGER,
          carried INTEGER NOT NULL,
          last_used INTEGER NOT NULL,
          resets_seen INTEGER NOT NULL,
          PRIMARY KEY (budget_id, from_at, window_id)
        ) WITHOUT ROWID`,
      ),
    ),
  },
  {
    // Each start of a run moves the spending already recorded for it to the root of its tree, looked up by run.
    // migration-guard-allow: on the 59,205 rows of a busy installation the build takes 50 ms in memory (2026-12-24), once
    id: '004-spend-by-run',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`CREATE INDEX budget_spend_run ON budget_spend (run_id)`)),
  },
]

/** The ledger column a budget scope reads. Installation reads every row. */
export const scopeColumn = {
  installation: null,
  project: 'project',
  thread: 'thread',
  agent: 'agent',
  participant: 'participant',
  trigger: 'trigger_id',
  run: 'root_run',
} as const

export type SpendColumn = Exclude<(typeof scopeColumn)[keyof typeof scopeColumn], null>

export interface SpendRow {
  readonly at: number
  readonly runId: string | null
  readonly rootRun: string | null
  readonly triggerId: string | null
  readonly project: string | null
  readonly thread: string | null
  readonly participant: string
  readonly agent: string | null
  readonly model: string
  readonly costMicros: number
  readonly tokens: number
}

export interface RunLink {
  readonly runId: string
  readonly rootRun: string
  readonly parentRun: string | null
  readonly triggerId: string | null
  readonly createdAt: number
}

export interface Totals {
  readonly costMicros: number
  readonly tokens: number
  readonly calls: number
}

/**
 * Where a `quotaShare` (or `windows`) rule started counting one provider window: the used percent it started from, that
 * window's reset time, the share carried from windows that already reset, and how many resets it has seen. Keyed by the
 * rule's `from` too, so re-setting a rule restarts it and the same `from` keeps it.
 */
export interface QuotaBaseline {
  readonly budgetId: string
  readonly from: number
  readonly windowId: string
  readonly usedAtStart: number
  readonly resetsAt: number | null
  readonly carried: number
  readonly lastUsed: number
  readonly resetsSeen: number
}

const DefinitionRow = Schema.Struct({ budget: Schema.fromJsonString(Budget) })
const LinkRow = Schema.Struct({
  run_id: Schema.String,
  root_run: Schema.String,
  parent_run: Schema.NullOr(Schema.String),
  trigger_id: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
})
const TotalsRow = Schema.Struct({ cost: Schema.NullOr(Schema.Number), tokens: Schema.NullOr(Schema.Number), calls: Schema.Number })
const HoldRow = Schema.Struct({
  run_id: Schema.String,
  subject: Schema.String,
  mode: Schema.Literals(['paused', 'refused']),
  reason: Schema.String,
  at: Schema.Number,
})
const RunIdRow = Schema.Struct({ run_id: Schema.String })
const RemainingRow = Schema.Struct({ subject: Schema.String, remaining: Schema.Number })
const SubjectRow = Schema.Struct({ subject: Schema.NullOr(Schema.String) })
const SeqRow = Schema.Struct({ seq: Schema.Number })
const BaselineRow = Schema.Struct({
  used_at_start: Schema.Number,
  resets_at: Schema.NullOr(Schema.Number),
  carried: Schema.Number,
  last_used: Schema.Number,
  resets_seen: Schema.Number,
})
const RevisionRow = Schema.Struct({ seq: Schema.Number, definitions: Schema.String })

const encodeBudget = Schema.encodeEffect(Schema.fromJsonString(Budget))

export type Store = Effect.Success<typeof makeStore>

export const makeStore = Effect.gen(function* () {
  yield* migrate({ plugin: 'budgets', migrations })
  const sql = yield* SqlClient.SqlClient
  const query =
    (what: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError(
          error =>
            new BudgetsStorageFailure({
              message: `budgets ${what} failed: ${String(error)}`,
              hint: 'Check that the installation database under NOTRECODE_HOME is writable, then retry.',
            }),
        ),
      )
  const rows = <S extends Schema.Top>(schema: S) => Schema.decodeUnknownEffect(Schema.Array(schema))

  /** `column = key`, or every row when the scope is the installation. */
  const subjectFilter = (column: SpendColumn | null, key: string | null) => (column === null || key === null ? sql`1 = 1` : sql`${sql(column)} = ${key}`)

  return {
    definitions: query('read definitions')(
      Effect.map(Effect.flatMap(sql`SELECT budget FROM budget_definitions ORDER BY id`, rows(DefinitionRow)), found => found.map(row => row.budget)),
    ),
    putDefinition: (budget: Budget, at: number) =>
      query('store definition')(
        Effect.flatMap(
          encodeBudget(budget),
          text =>
            sql`INSERT INTO budget_definitions (id, budget, updated_at) VALUES (${budget.id}, ${text}, ${at})
              ON CONFLICT (id) DO UPDATE SET budget = excluded.budget, updated_at = excluded.updated_at`,
        ),
      ),
    removeDefinition: (id: string) => query('remove definition')(sql`DELETE FROM budget_definitions WHERE id = ${id}`),

    /** Appends one spend fact and returns its sequence number. */
    record: (row: SpendRow) =>
      query('record spend')(
        Effect.map(
          Effect.flatMap(
            sql`INSERT INTO budget_spend (at, run_id, root_run, trigger_id, project, thread, participant, agent, model, cost_micros, tokens)
              VALUES (${row.at}, ${row.runId}, ${row.rootRun}, ${row.triggerId}, ${row.project}, ${row.thread}, ${row.participant}, ${row.agent}, ${row.model}, ${row.costMicros}, ${row.tokens})
              RETURNING seq`,
            rows(SeqRow),
          ),
          ([inserted]) => inserted?.seq ?? 0,
        ),
      ),
    /**
     * Changes the fact of one stored call whose amounts were corrected, and answers whether there was one. The run a budget
     * charged can differ from the call's own, so it only chooses between facts that are otherwise the same.
     */
    correct: (call: UsageCorrection) =>
      query('correct spend')(
        Effect.map(
          Effect.flatMap(
            sql`UPDATE budget_spend SET cost_micros = ${call.to.costMicros}, tokens = ${call.to.inputTokens + call.to.outputTokens}
              WHERE seq = (SELECT seq FROM budget_spend WHERE at = ${call.at} AND +thread IS ${call.thread} AND participant IS ${call.participant} AND model = ${call.model}
                AND cost_micros = ${call.from.costMicros} AND tokens = ${call.from.inputTokens + call.from.outputTokens} ORDER BY run_id IS ${call.run} DESC, seq LIMIT 1)
              RETURNING seq`,
            rows(SeqRow),
          ),
          changed => changed.length > 0,
        ),
      ),
    /**
     * What any process last wrote, in one lookup: the newest spend fact's sequence number (a cached total is valid while it
     * has not moved) and a fingerprint of the stored budgets (count and write times: a set or a remove moves it).
     */
    revision: query('read spend sequence')(
      Effect.map(
        Effect.flatMap(
          sql`SELECT (SELECT COALESCE(MAX(seq), 0) FROM budget_spend) AS seq,
            (SELECT COUNT(*) || ':' || COALESCE(SUM(updated_at), 0) FROM budget_definitions) AS definitions`,
          rows(RevisionRow),
        ),
        ([row]) => row ?? { seq: 0, definitions: '' },
      ),
    ),
    totals: (input: { readonly column: SpendColumn | null; readonly key: string | null; readonly from: number }) =>
      query('sum spend')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT SUM(cost_micros) AS cost, SUM(tokens) AS tokens, COUNT(*) AS calls FROM budget_spend
              WHERE at >= ${input.from} AND ${subjectFilter(input.column, input.key)}`,
            rows(TotalsRow),
          ),
          ([row]): Totals => ({ costMicros: row?.cost ?? 0, tokens: row?.tokens ?? 0, calls: row?.calls ?? 0 }),
        ),
      ),
    /** Subjects with spend in the window, for budgets that give every subject its own limit. Bounded: the fullest first. */
    subjects: (input: { readonly column: SpendColumn; readonly from: number; readonly limit: number; readonly thread?: string | undefined }) =>
      query('list subjects')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT ${sql(input.column)} AS subject FROM budget_spend WHERE at >= ${input.from} AND ${sql(input.column)} IS NOT NULL
              AND ${input.thread === undefined ? sql`1 = 1` : sql`thread = ${input.thread}`}
              GROUP BY ${sql(input.column)} ORDER BY SUM(cost_micros) DESC LIMIT ${input.limit}`,
            rows(SubjectRow),
          ),
          found => found.flatMap(row => (row.subject === null ? [] : [row.subject])),
        ),
      ),
    /** Runs that spent in the subject's window: the candidates a pause applies to. */
    runsIn: (input: { readonly column: SpendColumn | null; readonly key: string | null; readonly from: number }) =>
      query('list runs')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT DISTINCT run_id FROM budget_spend WHERE at >= ${input.from} AND run_id IS NOT NULL AND ${subjectFilter(input.column, input.key)}`,
            rows(RunIdRow),
          ),
          found => found.map(row => row.run_id),
        ),
      ),

    link: (runId: string) =>
      query('read run link')(
        Effect.map(Effect.flatMap(sql`SELECT * FROM budget_runs WHERE run_id = ${runId}`, rows(LinkRow)), ([row]) =>
          Option.map(Option.fromUndefinedOr(row), (found): RunLink => ({
            runId: found.run_id,
            rootRun: found.root_run,
            parentRun: found.parent_run,
            triggerId: found.trigger_id,
            createdAt: found.created_at,
          })),
        ),
      ),
    /** Records a run's place in its tree; spend it already recorded moves to the tree's root and trigger. */
    putLink: (link: RunLink) =>
      query('store run link')(
        sql.withTransaction(
          Effect.all(
            [
              sql`INSERT INTO budget_runs (run_id, root_run, parent_run, trigger_id, created_at)
                VALUES (${link.runId}, ${link.rootRun}, ${link.parentRun}, ${link.triggerId}, ${link.createdAt})
                ON CONFLICT (run_id) DO UPDATE SET root_run = excluded.root_run, parent_run = excluded.parent_run, trigger_id = excluded.trigger_id`,
              sql`UPDATE budget_runs SET root_run = ${link.rootRun} WHERE root_run = ${link.runId}`,
              sql`UPDATE budget_spend SET root_run = ${link.rootRun}, trigger_id = COALESCE(trigger_id, ${link.triggerId})
                WHERE run_id = ${link.runId} OR root_run = ${link.runId}`,
            ],
            { discard: true },
          ),
        ),
      ),
    treeRuns: (rootRun: string) =>
      query('list run tree')(
        Effect.map(Effect.flatMap(sql`SELECT run_id FROM budget_runs WHERE root_run = ${rootRun}`, rows(RunIdRow)), found => found.map(row => row.run_id)),
      ),

    /** True only for the first claim of this level in this window, so an alert or a pause happens once. */
    claimAlert: (input: { readonly budgetId: string; readonly subject: string; readonly windowStart: number; readonly level: string; readonly at: number }) =>
      query('record alert')(
        Effect.map(
          sql`INSERT OR IGNORE INTO budget_alerts (budget_id, subject, window_start, level, at)
            VALUES (${input.budgetId}, ${input.subject}, ${input.windowStart}, ${input.level}, ${input.at}) RETURNING budget_id`,
          inserted => inserted.length > 0,
        ),
      ),

    hold: (input: { readonly runId: string; readonly budgetId: string; readonly subject: string } & Omit<HeldRun, 'runId'>) =>
      query('record hold')(
        sql`INSERT INTO budget_holds (run_id, budget_id, subject, mode, reason, at, released_at)
          VALUES (${input.runId}, ${input.budgetId}, ${input.subject}, ${input.mode}, ${input.reason}, ${input.at}, NULL)
          ON CONFLICT (run_id, budget_id) DO UPDATE SET mode = excluded.mode, reason = excluded.reason, at = excluded.at, released_at = NULL`,
      ),
    holds: (input: { readonly budgetId: string; readonly subject?: string | undefined }) =>
      query('read holds')(
        Effect.map(
          Effect.flatMap(
            input.subject === undefined
              ? sql`SELECT run_id, subject, mode, reason, at FROM budget_holds WHERE budget_id = ${input.budgetId} AND released_at IS NULL ORDER BY at`
              : sql`SELECT run_id, subject, mode, reason, at FROM budget_holds
                  WHERE budget_id = ${input.budgetId} AND subject = ${input.subject} AND released_at IS NULL ORDER BY at`,
            rows(HoldRow),
          ),
          found => found.map(row => ({ subject: row.subject, held: { runId: row.run_id, mode: row.mode, reason: row.reason, at: row.at } satisfies HeldRun })),
        ),
      ),
    release: (input: { readonly runId: string; readonly budgetId: string; readonly at: number }) =>
      query('release hold')(sql`UPDATE budget_holds SET released_at = ${input.at} WHERE run_id = ${input.runId} AND budget_id = ${input.budgetId}`),

    grant: (input: { readonly budgetId: string; readonly subject: string; readonly calls: number }) =>
      query('grant override')(
        sql`INSERT INTO budget_overrides (budget_id, subject, remaining) VALUES (${input.budgetId}, ${input.subject}, ${input.calls})
          ON CONFLICT (budget_id, subject) DO UPDATE SET remaining = remaining + excluded.remaining`,
      ),
    /** Uses one allowance for the subject, else one granted to every subject (`*`). */
    consumeOverride: (input: { readonly budgetId: string; readonly subject: string }) =>
      query('use override')(
        Effect.gen(function* () {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the specific grant is used before the catch-all one
          for (const subject of [input.subject, '*']) {
            const used = yield* sql`UPDATE budget_overrides SET remaining = remaining - 1
              WHERE budget_id = ${input.budgetId} AND subject = ${subject} AND remaining > 0 RETURNING remaining`
            if (used.length > 0) return true
          }

          return false
        }),
      ),
    /** Lets every call of the run tree rooted at `rootRun` through the budget. */
    grantRun: (input: { readonly budgetId: string; readonly rootRun: string; readonly at: number }) =>
      query('grant run override')(
        sql`INSERT OR IGNORE INTO budget_run_overrides (budget_id, root_run, at) VALUES (${input.budgetId}, ${input.rootRun}, ${input.at})`,
      ),
    hasRunOverride: (input: { readonly budgetId: string; readonly rootRun: string }) =>
      query('read run override')(
        Effect.map(
          sql`SELECT root_run FROM budget_run_overrides WHERE budget_id = ${input.budgetId} AND root_run = ${input.rootRun}`,
          found => found.length > 0,
        ),
      ),
    overrides: (budgetId: string) =>
      query('read overrides')(
        Effect.map(
          Effect.flatMap(sql`SELECT subject, remaining FROM budget_overrides WHERE budget_id = ${budgetId} AND remaining > 0`, rows(RemainingRow)),
          found => new Map(found.map(row => [row.subject, row.remaining])),
        ),
      ),

    baseline: (input: { readonly budgetId: string; readonly from: number; readonly windowId: string }) =>
      query('read quota baseline')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT used_at_start, resets_at, carried, last_used, resets_seen FROM budget_quota_baselines
              WHERE budget_id = ${input.budgetId} AND from_at = ${input.from} AND window_id = ${input.windowId}`,
            rows(BaselineRow),
          ),
          found =>
            Option.map(Option.fromUndefinedOr(found[0]), (row): QuotaBaseline => ({
              ...input,
              usedAtStart: row.used_at_start,
              resetsAt: row.resets_at,
              carried: row.carried,
              lastUsed: row.last_used,
              resetsSeen: row.resets_seen,
            })),
        ),
      ),
    putBaseline: (baseline: QuotaBaseline) =>
      query('store quota baseline')(
        sql`INSERT INTO budget_quota_baselines (budget_id, from_at, window_id, used_at_start, resets_at, carried, last_used, resets_seen)
          VALUES (${baseline.budgetId}, ${baseline.from}, ${baseline.windowId}, ${baseline.usedAtStart}, ${baseline.resetsAt}, ${baseline.carried}, ${baseline.lastUsed}, ${baseline.resetsSeen})
          ON CONFLICT (budget_id, from_at, window_id) DO UPDATE SET used_at_start = excluded.used_at_start, resets_at = excluded.resets_at,
            carried = excluded.carried, last_used = excluded.last_used, resets_seen = excluded.resets_seen`,
      ),
  }
})
