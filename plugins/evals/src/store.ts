import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { EvalFailure, EvalResult, Submission } from './contracts.ts'
import { ScoreLine } from './options.ts'

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-evals-results',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE evals_results (
            eval_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            at INTEGER NOT NULL,
            task TEXT NOT NULL,
            config TEXT NOT NULL,
            model TEXT,
            preset TEXT,
            attempt INTEGER NOT NULL,
            dry INTEGER NOT NULL,
            pass INTEGER NOT NULL,
            detail TEXT NOT NULL,
            cost_micros INTEGER NOT NULL,
            input_tokens INTEGER NOT NULL,
            output_tokens INTEGER NOT NULL,
            millis INTEGER NOT NULL,
            budget_micros INTEGER NOT NULL,
            PRIMARY KEY (eval_id, seq)
          )`,
          sql`CREATE INDEX evals_results_by_at ON evals_results (at DESC)`,
        ]),
      ),
    ),
  },
  {
    id: '002-evals-scores',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE evals_results ADD COLUMN score REAL NOT NULL DEFAULT 0`,
          sql`ALTER TABLE evals_results ADD COLUMN threshold REAL NOT NULL DEFAULT 1`,
          sql`ALTER TABLE evals_results ADD COLUMN scores TEXT NOT NULL DEFAULT '[]'`,
          sql`ALTER TABLE evals_results ADD COLUMN judge_model TEXT`,
          sql`ALTER TABLE evals_results ADD COLUMN judge_cost_micros INTEGER NOT NULL DEFAULT 0`,
        ]),
      ),
    ),
  },
  {
    id: '003-evals-hashes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE evals_results ADD COLUMN role TEXT`,
          sql`ALTER TABLE evals_results ADD COLUMN task_hash TEXT NOT NULL DEFAULT ''`,
          sql`ALTER TABLE evals_results ADD COLUMN role_hash TEXT`,
          sql`ALTER TABLE evals_results ADD COLUMN skill_hash TEXT`,
        ]),
      ),
    ),
  },
  {
    id: '004-evals-stopped',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE evals_results ADD COLUMN stopped TEXT`)),
  },
  {
    id: '005-evals-cost-estimated',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE evals_results ADD COLUMN cost_estimated INTEGER NOT NULL DEFAULT 0`),
    ),
  },
  {
    id: '006-evals-tool-calls',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE evals_results ADD COLUMN tool_calls INTEGER NOT NULL DEFAULT 0`),
    ),
  },
  {
    id: '007-evals-subagents',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE evals_results ADD COLUMN subagents INTEGER NOT NULL DEFAULT 0`),
    ),
  },
  {
    id: '008-evals-tokens',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE evals_results ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0`,
          sql`ALTER TABLE evals_results ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0`,
        ]),
      ),
    ),
  },
  {
    id: '009-evals-skills',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE evals_results ADD COLUMN skill TEXT`,
          sql`ALTER TABLE evals_results ADD COLUMN skill_mode TEXT`,
          sql`ALTER TABLE evals_results ADD COLUMN skills_loaded TEXT NOT NULL DEFAULT '[]'`,
          sql`ALTER TABLE evals_results ADD COLUMN submission TEXT`,
        ]),
      ),
    ),
  },
]

const Row = Schema.Struct({
  eval_id: Schema.String,
  at: Schema.Number,
  task: Schema.String,
  config: Schema.String,
  model: Schema.NullOr(Schema.String),
  preset: Schema.NullOr(Schema.String),
  attempt: Schema.Number,
  dry: Schema.Number,
  pass: Schema.Number,
  detail: Schema.String,
  cost_micros: Schema.Number,
  input_tokens: Schema.Number,
  output_tokens: Schema.Number,
  cached_tokens: Schema.Number,
  reasoning_tokens: Schema.Number,
  millis: Schema.Number,
  budget_micros: Schema.Number,
  score: Schema.Number,
  threshold: Schema.Number,
  scores: Schema.fromJsonString(Schema.Array(ScoreLine)),
  judge_model: Schema.NullOr(Schema.String),
  judge_cost_micros: Schema.Number,
  role: Schema.NullOr(Schema.String),
  task_hash: Schema.String,
  role_hash: Schema.NullOr(Schema.String),
  skill_hash: Schema.NullOr(Schema.String),
  skill: Schema.NullOr(Schema.String),
  skill_mode: Schema.NullOr(Schema.String),
  skills_loaded: Schema.fromJsonString(Schema.Array(Schema.String)),
  submission: Schema.NullOr(Schema.fromJsonString(Submission)),
  stopped: Schema.NullOr(Schema.String),
  cost_estimated: Schema.Number,
  tool_calls: Schema.Number,
  subagents: Schema.Number,
})
const encodeScores = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ScoreLine)))
const encodeNames = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const encodeSubmission = Schema.encodeSync(Schema.NullOr(Schema.fromJsonString(Submission)))
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeNewest = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ eval_id: Schema.String })))
const asResult = Schema.decodeUnknownEffect(EvalResult)
const decodeHistory = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      eval_id: Schema.String,
      at: Schema.Number,
      task: Schema.String,
      config: Schema.String,
      model: Schema.NullOr(Schema.String),
      role: Schema.NullOr(Schema.String),
      task_hash: Schema.String,
      role_hash: Schema.NullOr(Schema.String),
      skill_hash: Schema.NullOr(Schema.String),
      dry: Schema.Number,
      runs: Schema.Number,
      passed: Schema.Number,
      score: Schema.Number,
      cost_micros: Schema.Number,
      cost_estimated: Schema.Number,
      millis: Schema.Number,
    }),
  ),
)

const storageFailure = (cause: { readonly message: string }) =>
  new EvalFailure({
    message: `the eval results could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database is writable and not locked by another process, then retry.',
  })

/** The results table: one row per run, in the order the eval ran them. */
export const makeStore = (sql: SqlClient.SqlClient) => {
  const record = (result: EvalResult, seq: number) =>
    sql`INSERT INTO evals_results (eval_id, seq, at, task, config, model, preset, attempt, dry, pass, detail, cost_micros, input_tokens, output_tokens, cached_tokens, reasoning_tokens,
                                   millis, budget_micros, score, threshold, scores, judge_model, judge_cost_micros, role, task_hash, role_hash, skill_hash, stopped, cost_estimated, tool_calls, subagents,
                                   skill, skill_mode, skills_loaded, submission)
        VALUES (${result.evalId}, ${seq}, ${result.at}, ${result.task}, ${result.config}, ${result.model}, ${result.preset}, ${result.attempt},
                ${result.dry ? 1 : 0}, ${result.pass ? 1 : 0}, ${result.detail}, ${result.costMicros}, ${result.inputTokens}, ${result.outputTokens},
                ${result.cachedTokens}, ${result.reasoningTokens}, ${result.millis}, ${result.budgetMicros}, ${result.score}, ${result.threshold}, ${encodeScores(result.scores)}, ${result.judgeModel},
                ${result.judgeCostMicros}, ${result.role}, ${result.taskHash}, ${result.roleHash}, ${result.skillHash}, ${result.stopped}, ${result.costEstimated ? 1 : 0}, ${result.toolCalls},
                ${result.subagents}, ${result.skill}, ${result.skillMode}, ${encodeNames(result.skillsLoaded)}, ${encodeSubmission(result.submission)})`.pipe(
      Effect.asVoid,
      Effect.mapError(storageFailure),
    )

  const newest = sql`SELECT eval_id FROM evals_results ORDER BY at DESC, seq DESC LIMIT 1`.pipe(
    Effect.flatMap(decodeNewest),
    Effect.map(rows => rows[0]?.eval_id ?? null),
    Effect.mapError(storageFailure),
  )

  const results = (evalId: string) =>
    sql`SELECT * FROM evals_results WHERE eval_id = ${evalId} ORDER BY seq`.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(rows =>
        Effect.forEach(rows, row =>
          asResult({
            evalId: row.eval_id,
            at: row.at,
            task: row.task,
            config: row.config,
            model: row.model,
            preset: row.preset,
            role: row.role,
            taskHash: row.task_hash,
            roleHash: row.role_hash,
            skillHash: row.skill_hash,
            skill: row.skill,
            skillMode: row.skill_mode,
            skillsLoaded: row.skills_loaded,
            submission: row.submission,
            attempt: row.attempt,
            dry: row.dry === 1,
            pass: row.pass === 1,
            detail: row.detail,
            costMicros: row.cost_micros,
            costEstimated: row.cost_estimated === 1,
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens,
            cachedTokens: row.cached_tokens,
            reasoningTokens: row.reasoning_tokens,
            toolCalls: row.tool_calls,
            subagents: row.subagents,
            millis: row.millis,
            budgetMicros: row.budget_micros,
            score: row.score,
            threshold: row.threshold,
            scores: row.scores,
            judgeModel: row.judge_model,
            judgeCostMicros: row.judge_cost_micros,
            stopped: row.stopped,
          }),
        ),
      ),
      Effect.mapError(storageFailure),
    )

  /** One line per eval, task and configuration, newest eval first: what `evals.history` compares. */
  const history = (input: { readonly task: string | null; readonly limit: number }) =>
    sql`SELECT eval_id, MIN(at) AS at, task, config, MAX(model) AS model, MAX(role) AS role, MAX(task_hash) AS task_hash, MAX(role_hash) AS role_hash,
               MAX(skill_hash) AS skill_hash, MAX(dry) AS dry, COUNT(*) AS runs, SUM(pass) AS passed, AVG(score) AS score,
               SUM(cost_micros) AS cost_micros, MAX(cost_estimated) AS cost_estimated, SUM(millis) AS millis
        FROM evals_results
        WHERE ${input.task === null ? sql`1 = 1` : sql`task = ${input.task}`}
        GROUP BY eval_id, task, config
        ORDER BY MIN(at) DESC, task, config
        LIMIT ${input.limit}`.pipe(
      Effect.flatMap(decodeHistory),
      Effect.map(rows =>
        rows.map(row => ({
          evalId: row.eval_id,
          at: row.at,
          task: row.task,
          config: row.config,
          model: row.model,
          role: row.role,
          taskHash: row.task_hash,
          roleHash: row.role_hash,
          skillHash: row.skill_hash,
          dry: row.dry === 1,
          runs: row.runs,
          passed: row.passed,
          score: row.score,
          costMicros: row.cost_micros,
          costEstimated: row.cost_estimated === 1,
          millis: row.millis,
        })),
      ),
      Effect.mapError(storageFailure),
    )

  return { record, newest, results, history }
}
