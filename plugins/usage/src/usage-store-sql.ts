import { Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import { type Migration, migrate, rewriteInBatches } from '@notrecode/storage'
import { CacheMisses, type UsageEntry, UsageGroup, UsageOutcome, UsagePurpose, UsageQuery, UsageStoreError } from '@notrecode/runtime-contracts/usage'
import type { UsageRequestsQuery } from './usage-contracts.ts'
import { usageArchiveMigrations } from './usage-archive.ts'
import { type UsageDashboardRead, UsageDashboards, type UsageSlot } from './usage-dashboard.ts'
import { modelKeySql } from './usage-model-key.ts'
import { defaultRequestsLimit, type ImportedUsageEntry, UsageStore } from './usage-store.ts'

/** What `usage_thread_totals` sums of a thread's calls, beside their number: each column, and what one call adds to it. */
const threadSums = {
  model_calls: 'model_calls',
  input_tokens: 'input_tokens',
  output_tokens: 'output_tokens',
  cached_tokens: 'cached_tokens',
  cache_write_tokens: 'cache_write_tokens',
  reasoning_tokens: 'reasoning_tokens',
  cost_micros: 'cost_micros',
  estimated_calls: '1 - measured',
} as const
const threadSumColumns = Object.keys(threadSums).join(', ')

/** `calls = calls + 1, input_tokens = input_tokens + NEW.input_tokens, …` for the call a trigger names `row`. */
const threadSumsMoved = (sign: '+' | '-', row: 'NEW' | 'OLD') =>
  [
    `calls = calls ${sign} 1`,
    ...Object.entries(threadSums).map(([column, added]) => `${column} = ${column} ${sign} (${added.replace(/[a-z_]+$/, name => `${row}.${name}`)})`),
  ].join(', ')

/**
 * The triggers that keep `usage_thread_totals` equal to the stored calls: recorded, imported, restored, corrected or pruned.
 * `counted` narrows them to the calls the fill has passed. The row is made with a plain `INSERT … WHERE NOT EXISTS`: an
 * `OR IGNORE` on the statement that fires a trigger replaces the conflict rule of the statements inside it.
 */
const threadTotalTriggers = (counted: (row: 'NEW' | 'OLD') => string = () => '') => {
  const add = `INSERT INTO usage_thread_totals (thread) SELECT NEW.thread
        WHERE NEW.thread IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usage_thread_totals WHERE thread = NEW.thread);
      UPDATE usage_thread_totals SET ${threadSumsMoved('+', 'NEW')} WHERE thread = NEW.thread;`
  const remove = `UPDATE usage_thread_totals SET ${threadSumsMoved('-', 'OLD')} WHERE thread = OLD.thread;
      DELETE FROM usage_thread_totals WHERE thread = OLD.thread AND calls = 0;`

  return [
    `CREATE TRIGGER usage_thread_totals_added AFTER INSERT ON usage_entries ${counted('NEW')} BEGIN ${add} END`,
    `CREATE TRIGGER usage_thread_totals_removed AFTER DELETE ON usage_entries ${counted('OLD')} BEGIN ${remove} END`,
    `CREATE TRIGGER usage_thread_totals_changed
      AFTER UPDATE OF thread, model_calls, input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens, cost_micros, measured
      ON usage_entries ${counted('OLD')} BEGIN ${remove} ${add} END`,
  ]
}

const runStatements = (statements: ReadonlyArray<string>) =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.forEach(statements, statement => sql.unsafe(statement), { discard: true }))

/** Adds the calls whose id is in `range` to their threads' totals. `NOT INDEXED` reads them in the order they lie on disk. */
const addThreadTotals = (range: string) => `INSERT INTO usage_thread_totals (thread, calls, ${threadSumColumns})
  SELECT thread, COUNT(*), ${Object.values(threadSums)
    .map(added => `SUM(${added})`)
    .join(', ')}
  FROM usage_entries NOT INDEXED WHERE ${range} AND thread IS NOT NULL GROUP BY thread
  ON CONFLICT (thread) DO UPDATE SET calls = calls + excluded.calls, ${Object.keys(threadSums)
    .map(column => `${column} = ${column} + excluded.${column}`)
    .join(', ')}`

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001_usage_entries',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE usage_entries (
        id INTEGER PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        participant TEXT NOT NULL,
        thread TEXT,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        cost_micros INTEGER NOT NULL,
        measured INTEGER NOT NULL,
        at INTEGER NOT NULL
      )`
      yield* sql`CREATE INDEX usage_entries_at ON usage_entries (at)`
    }),
  },
  {
    id: '002_usage_cache_writes',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Rows already written keep 0: no provider recorded a write before this column existed.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0`
    }),
  },
  {
    id: '003_usage_account_project',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Existing rows keep null: no recorder reported who paid or which project before these columns existed, and a
      // guessed value would put someone's cost on the wrong account.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN account TEXT`
      yield* sql`ALTER TABLE usage_entries ADD COLUMN project TEXT`
      yield* sql`CREATE INDEX usage_entries_provider ON usage_entries (provider)`
      yield* sql`CREATE INDEX usage_entries_account ON usage_entries (account)`
      yield* sql`CREATE INDEX usage_entries_project ON usage_entries (project)`
    }),
  },
  {
    id: '004_usage_thread_at',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // A thread's route list reads its calls in time order: one index walk instead of a scan of every thread's usage.
      yield* sql`CREATE INDEX usage_entries_thread_at ON usage_entries (thread, at)`
    }),
  },
  {
    id: '005_usage_request_outcome',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Rows already written answered (no recorder wrote a failure before) and were never timed: null stays unknown.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN purpose TEXT`
      yield* sql`ALTER TABLE usage_entries ADD COLUMN outcome TEXT NOT NULL DEFAULT 'succeeded'`
      yield* sql`ALTER TABLE usage_entries ADD COLUMN duration_ms INTEGER`
      yield* sql`ALTER TABLE usage_entries ADD COLUMN ttft_ms INTEGER`
      yield* sql`ALTER TABLE usage_entries ADD COLUMN reason TEXT`
    }),
  },
  {
    id: '008_usage_reasoning_tokens',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Rows written before this column reported no reasoning apart from their output: 0 is what they meant.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0`
    }),
  },
  {
    id: '009_usage_import_key',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Rows recorded live keep null: they came from no import, and a rerun of an import must never match them.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN source TEXT`
      yield* sql`ALTER TABLE usage_entries ADD COLUMN source_id TEXT`
      yield* sql`CREATE UNIQUE INDEX usage_entries_by_source ON usage_entries (source, source_id) WHERE source IS NOT NULL`
    }),
  },
  {
    id: '010_usage_model_calls',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Rows already written stood for one request each, but a CLI turn's row: 1 is what most meant, and the rest is unknown.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN model_calls INTEGER NOT NULL DEFAULT 1`
    }),
  },
  {
    id: '011_usage_run',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Rows written before this column name no run: a plan's meter reads them as no tokens, never as another run's.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN run_id TEXT`
      yield* sql`CREATE INDEX usage_entries_run ON usage_entries (run_id)`
    }),
  },
  {
    id: '012_usage_dsh_prompt_tokens',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // DSH imports stored only the uncached part of each prompt, so their cache hit read above 100%: add the cache
      // reads and writes back, as usage.import now does. DSH's Vibe route already wrote the whole prompt.
      yield* sql`UPDATE usage_entries SET input_tokens = input_tokens + cached_tokens + cache_write_tokens
        WHERE source = 'dsh' AND provider <> 'vibe-cli'`
    }),
  },
  {
    id: '013_usage_claude_code_opus_alias',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // A warm Claude Code turn was filed under the `--model` alias it started with until its result named the model;
      // every such row ran while `opus` meant Opus 5.5.
      yield* sql`UPDATE usage_entries SET model = 'claude-opus-5-5' WHERE provider = 'claude-code' AND model = 'opus'`
    }),
  },
  {
    // A table of its own: a unique column on `usage_entries` would rewrite or index a table that holds every call.
    id: '014_usage_once',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`CREATE TABLE usage_once (once TEXT NOT NULL PRIMARY KEY) WITHOUT ROWID`)),
  },
  {
    id: '015_usage_cache_misses',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // One JSON object per row: rows already written keep null, since nobody recorded what caused their misses.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN cache_misses TEXT`
    }),
  },
  {
    // Every recorded call wrote this index and no read used it: a report by run names its thread and finds its calls by that.
    id: '016_usage_run_index_dropped',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`DROP INDEX usage_entries_run`)),
  },
  // What each thread spent, one row a thread: opening a thread asks for it, and summing the thread's calls read a page of
  // the disk for nearly each of them (1.1 s on 2026-12-24). A call counts once: by the fill when it passes the call's id, by
  // the triggers from then on.
  rewriteInBatches({
    id: '017_usage_thread_totals',
    table: 'usage_entries',
    batchSize: 2000,
    prepare: runStatements([
      `CREATE TABLE usage_thread_totals (thread TEXT NOT NULL PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, ${Object.keys(threadSums)
        .map(column => `${column} INTEGER NOT NULL DEFAULT 0`)
        .join(', ')}) WITHOUT ROWID`,
      'CREATE TABLE usage_thread_totals_fill (through INTEGER NOT NULL)',
      'INSERT INTO usage_thread_totals_fill (through) VALUES (0)',
      ...threadTotalTriggers(row => `WHEN ${row}.id <= (SELECT through FROM usage_thread_totals_fill)`),
    ]),
    rewrite: ({ after, upTo }) => runStatements([addThreadTotals(`id > ${after} AND id <= ${upTo}`), `UPDATE usage_thread_totals_fill SET through = ${upTo}`]),
  }),
  {
    // The calls another process recorded since the last batch, then the triggers count every call.
    id: '018_usage_thread_totals_filled',
    run: runStatements([
      addThreadTotals('id > (SELECT through FROM usage_thread_totals_fill)'),
      'DROP TRIGGER usage_thread_totals_added',
      'DROP TRIGGER usage_thread_totals_removed',
      'DROP TRIGGER usage_thread_totals_changed',
      'DROP TABLE usage_thread_totals_fill',
      ...threadTotalTriggers(),
    ]),
  },
  {
    id: '019_usage_output_ms',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Rows already written keep null: a CLI turn's duration holds its tools, and nobody recorded how long they ran.
      yield* sql`ALTER TABLE usage_entries ADD COLUMN output_ms INTEGER`
    }),
  },
]

const CacheMissesJson = Schema.fromJsonString(CacheMisses)
const encodeCacheMisses = Schema.encodeSync(CacheMissesJson)

/** One cause summed over a slot; a row whose recorder named no cause counts its misses as unclassified. */
const causeSum = (cause: keyof CacheMisses) =>
  cause === 'unclassified'
    ? `SUM(CASE WHEN cache_misses IS NOT NULL THEN json_extract(cache_misses, '$.unclassified') WHEN input_tokens > cached_tokens THEN input_tokens - cached_tokens ELSE 0 END) AS "unclassified"`
    : `COALESCE(SUM(json_extract(cache_misses, '$.${cause}')), 0) AS "${cause}"`
const causeSums = UsageDashboards.causes.map(causeSum).join(', ')

/** One `usage_entries` row as SQL answers it: `measured` is 0 or 1, and a column written before 005 may be null. */
const EntryRow = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  participant: Schema.String,
  thread: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  cachedTokens: Schema.Number,
  cacheWriteTokens: Schema.Number,
  reasoningTokens: Schema.Number,
  modelCalls: Schema.Number,
  costMicros: Schema.Number,
  measured: Schema.Number,
  purpose: Schema.NullOr(UsagePurpose),
  outcome: UsageOutcome,
  durationMs: Schema.NullOr(Schema.Number),
  ttftMs: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
  at: Schema.Number,
  run: Schema.NullOr(Schema.String),
  cacheMisses: Schema.NullOr(CacheMissesJson),
  outputMs: Schema.NullOr(Schema.Number),
})

const entryOf = (row: typeof EntryRow.Type): UsageEntry => {
  const entry: UsageEntry = {
    provider: row.provider,
    model: row.model,
    participant: row.participant,
    account: row.account,
    project: row.project,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cachedTokens: row.cachedTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    reasoningTokens: row.reasoningTokens,
    ...(row.cacheMisses === null ? {} : { cacheMisses: row.cacheMisses }),
    ...(row.modelCalls === 1 ? {} : { modelCalls: row.modelCalls }),
    costMicros: row.costMicros,
    measured: row.measured === 1,
    purpose: row.purpose,
    outcome: row.outcome,
    durationMs: row.durationMs,
    ttftMs: row.ttftMs,
    ...(row.outputMs === null ? {} : { outputMs: row.outputMs }),
    reason: row.reason,
    at: row.at,
  }
  const threaded = row.thread === null ? entry : { ...entry, thread: row.thread }
  return row.run === null ? threaded : { ...threaded, run: row.run }
}

const entryColumns = `provider, model, participant, thread, account, project, input_tokens AS "inputTokens", output_tokens AS "outputTokens",
  cached_tokens AS "cachedTokens", cache_write_tokens AS "cacheWriteTokens", reasoning_tokens AS "reasoningTokens", model_calls AS "modelCalls", cost_micros AS "costMicros", measured, purpose, outcome,
  duration_ms AS "durationMs", ttft_ms AS "ttftMs", reason, at, run_id AS "run", cache_misses AS "cacheMisses", output_ms AS "outputMs"`

/** One slot as SQL sums it: `current` is 0 or 1. */
const SlotRow = Schema.Struct({
  slot: Schema.Number,
  current: Schema.Number,
  model: Schema.String,
  provider: Schema.String,
  account: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  purpose: Schema.NullOr(UsagePurpose),
  thread: Schema.NullOr(Schema.String),
  lastAt: Schema.Number,
  requests: Schema.Number,
  failures: Schema.Number,
  estimatedCalls: Schema.Number,
  inputTokens: Schema.Number,
  cachedTokens: Schema.Number,
  cacheWriteTokens: Schema.Number,
  outputTokens: Schema.Number,
  costMicros: Schema.Number,
  ...CacheMisses.fields,
})

const slotOf = (row: typeof SlotRow.Type): UsageSlot => ({
  slot: row.slot,
  current: row.current === 1,
  model: row.model,
  provider: row.provider,
  account: row.account,
  project: row.project,
  purpose: row.purpose,
  thread: row.thread,
  lastAt: row.lastAt,
  requests: row.requests,
  failures: row.failures,
  estimatedCalls: row.estimatedCalls,
  inputTokens: row.inputTokens,
  cachedTokens: row.cachedTokens,
  cacheWriteTokens: row.cacheWriteTokens,
  outputTokens: row.outputTokens,
  costMicros: row.costMicros,
  misses: UsageDashboards.missesOf(row),
})

const LatencyRow = Schema.Struct({ start: Schema.Number, metric: Schema.Literals(['ttft', 'duration']), p50: Schema.Number, p90: Schema.Number })

const decodeSlots = Schema.decodeUnknownEffect(Schema.Array(SlotRow))
const decodeLatencies = Schema.decodeUnknownEffect(Schema.Array(LatencyRow))

const OutcomeCount = Schema.Struct({ outcome: UsageOutcome, count: Schema.Number })

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(EntryRow))
const decodeCounts = Schema.decodeUnknownEffect(Schema.Array(OutcomeCount))

const UsageCallRow = Schema.Struct({ account: Schema.NullOr(Schema.String), provider: Schema.String, model: Schema.String, at: Schema.Number })

/** The output tokens whose time is known, and that time. */
const SpeedRow = Schema.Struct({ outputMs: Schema.Number, outputTokens: Schema.Number })

const TimingRow = Schema.Struct({
  ttftCalls: Schema.Number,
  ttftMs: Schema.Number,
  outputMs: Schema.Number,
  outputTokens: Schema.Number,
})

const groupColumns = {
  participant: 'participant',
  thread: 'thread',
  model: modelKeySql,
  provider: 'provider',
  account: 'account',
  project: 'project',
  run: 'run_id',
} as const

/**
 * The `SELECT` expression a group key comes from. A column groups on itself; `hour` has no column, so it is integer
 * division to the hour's start, cast so every store answers text — SQLite, Postgres and D1 all divide integers the
 * same way and none of them needs `strftime`, which D1 lacks. Epoch milliseconds are 13 digits, so text order is time
 * order, the same order the memory store's sorted keys take.
 */
const hourExpression = 'CAST((at / 3600000) * 3600000 AS TEXT)'

const toStoreError = (error: { readonly message: string }) =>
  new UsageStoreError({ reason: `usage store query failed: ${error.message}. Check the SQL connection, or provide memoryUsageStore instead.` })

/** Splits a batch into statements under SQLite's 999-parameter default: 21 columns × 40 rows. */
const chunkOf = <A>(items: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> => {
  const chunks: Array<ReadonlyArray<A>> = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  return chunks
}

/** Persists usage in any `effect/sql` client (SQLite, Postgres, D1, …). Runs its migrations when the layer builds. */
export const sqlUsageStore: Layer.Layer<UsageStore, SqlError, SqlClient.SqlClient> = Layer.effect(
  UsageStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* migrate({ plugin: 'observability', migrations: [...migrations, ...usageArchiveMigrations] })

    // A day whose calls were all pruned and none restored reads from its rollup, under usage_entries' column names.
    const prunedDaily = sql`SELECT CAST(strftime('%s', hour) AS INTEGER) * 1000 AS at, provider, model, NULLIF(account, '') AS account,
        NULLIF(project, '') AS project, calls, model_calls, input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens,
        cost_micros, estimated_calls
      FROM usage_hourly
      WHERE substr(hour, 1, 10) IN (SELECT day FROM usage_archive_segments GROUP BY day HAVING COUNT(pruned_at) = COUNT(*) AND COUNT(restored_at) = 0)`
    const groupExpression = (groupBy: UsageQuery['groupBy']) => (groupBy === 'hour' ? sql.literal(hourExpression) : sql.literal(groupColumns[groupBy]))
    // Only the filters a query sets: `(? IS NULL OR thread = ?)` cannot use an index and scanned every entry.
    const filterOf = (query: UsageQuery) =>
      sql.and([
        ...(query.from === undefined ? [] : [sql`at >= ${query.from}`]),
        ...(query.to === undefined ? [] : [sql`at < ${query.to}`]),
        ...(query.participant === undefined ? [] : [sql`participant = ${query.participant}`]),
        ...(query.thread === undefined ? [] : [sql`thread = ${query.thread}`]),
        ...(query.model === undefined ? [] : [sql`(model = ${query.model} OR ${sql.literal(modelKeySql)} = ${query.model})`]),
        ...(query.provider === undefined ? [] : [sql`provider = ${query.provider}`]),
        ...(query.account === undefined ? [] : [sql`account = ${query.account}`]),
        ...(query.project === undefined ? [] : [sql`project = ${query.project}`]),
      ])
    const findGroups = SqlSchema.findAll({
      Request: UsageQuery,
      Result: UsageGroup,
      execute: query => {
        const column = groupExpression(query.groupBy)
        const recent = sql`SELECT ${column} AS "key", COUNT(*) AS "calls", SUM(model_calls) AS "modelCalls", SUM(input_tokens) AS "inputTokens",
            SUM(output_tokens) AS "outputTokens", SUM(cached_tokens) AS "cachedTokens", SUM(cache_write_tokens) AS "cacheWriteTokens",
            SUM(reasoning_tokens) AS "reasoningTokens", SUM(cost_micros) AS "costMicros", SUM(1 - measured) AS "estimatedCalls"
          FROM usage_entries WHERE ${filterOf(query)} GROUP BY ${column}`
        // A rollup has no thread, participant or run: those reports cover the calls still stored, the last 30 days by default.
        const rolledUp =
          query.groupBy !== 'thread' &&
          query.groupBy !== 'participant' &&
          query.groupBy !== 'run' &&
          query.thread === undefined &&
          query.participant === undefined
        const calls = rolledUp
          ? sql`${recent} UNION ALL SELECT ${column}, SUM(calls), SUM(model_calls), SUM(input_tokens), SUM(output_tokens), SUM(cached_tokens),
              SUM(cache_write_tokens), SUM(reasoning_tokens), SUM(cost_micros), SUM(estimated_calls)
            FROM (${prunedDaily}) AS pruned WHERE ${filterOf(query)} GROUP BY ${column}`
          : recent
        return sql`SELECT "key", SUM("calls") AS "calls", SUM("modelCalls") AS "modelCalls", SUM("inputTokens") AS "inputTokens",
            SUM("outputTokens") AS "outputTokens", SUM("cachedTokens") AS "cachedTokens", SUM("cacheWriteTokens") AS "cacheWriteTokens",
            SUM("reasoningTokens") AS "reasoningTokens", SUM("costMicros") AS "costMicros", SUM("estimatedCalls") AS "estimatedCalls"
          FROM (${calls}) AS calls GROUP BY "key" ORDER BY "key"`
      },
    })
    const findThreadTotals = SqlSchema.findAll({
      Request: Schema.String,
      Result: UsageGroup,
      execute: thread =>
        sql`SELECT thread AS "key", calls, model_calls AS "modelCalls", input_tokens AS "inputTokens", output_tokens AS "outputTokens",
            cached_tokens AS "cachedTokens", cache_write_tokens AS "cacheWriteTokens", reasoning_tokens AS "reasoningTokens",
            cost_micros AS "costMicros", estimated_calls AS "estimatedCalls"
          FROM usage_thread_totals WHERE thread = ${thread}`,
    })
    /** One thread's whole spend is kept summed; any narrower question is summed from the calls. */
    const wholeThread = ({ groupBy, thread, ...narrower }: UsageQuery) =>
      groupBy === 'thread' && Object.values(narrower).every(value => value === undefined) ? thread : undefined
    const findCalls = SqlSchema.findAll({
      Request: Schema.Struct({ thread: Schema.String, limit: Schema.Number }),
      Result: UsageCallRow,
      execute: query =>
        sql`SELECT account, provider, model, at FROM (
            SELECT account, provider, model, at, id FROM usage_entries WHERE thread = ${query.thread} ORDER BY at DESC, id DESC LIMIT ${query.limit}
          ) ORDER BY at ASC, id ASC`,
    })
    // Portable aggregates (no `MAX(a, b)`, which Postgres spells `GREATEST`): the same sums the memory store folds.
    const findTiming = SqlSchema.findAll({
      Request: Schema.Struct({ thread: Schema.String }),
      Result: TimingRow,
      execute: query =>
        sql`SELECT COUNT(ttft_ms) AS "ttftCalls",
            COALESCE(SUM(ttft_ms), 0) AS "ttftMs",
            COALESCE(SUM(CASE WHEN output_tokens > 0 THEN output_ms END), 0) AS "outputMs",
            COALESCE(SUM(CASE WHEN output_ms IS NOT NULL THEN output_tokens END), 0) AS "outputTokens"
          FROM usage_entries WHERE thread = ${query.thread}`,
    })
    // The rows of the latest turn's run alone, found by the thread's index: never a second read of the whole thread.
    const findLastTurn = SqlSchema.findAll({
      Request: Schema.Struct({ thread: Schema.String }),
      Result: SpeedRow,
      execute: query =>
        sql`SELECT COALESCE(SUM(CASE WHEN output_tokens > 0 THEN output_ms END), 0) AS "outputMs",
            COALESCE(SUM(CASE WHEN output_ms IS NOT NULL THEN output_tokens END), 0) AS "outputTokens"
          FROM usage_entries WHERE thread = ${query.thread} AND purpose = 'agent' AND run_id = (
            SELECT run_id FROM usage_entries WHERE thread = ${query.thread} AND purpose = 'agent' ORDER BY at DESC, id DESC LIMIT 1
          )`,
    })
    /** The request log's filters, outcome aside, as one `WHERE`: the page and the per-outcome counts share it. */
    const requestFilter = (query: UsageRequestsQuery) => {
      const search = query.search?.trim().toLowerCase() ?? ''
      const like = `%${search.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
      return sql`(${query.from ?? null} IS NULL OR at >= ${query.from ?? null})
        AND (${query.to ?? null} IS NULL OR at < ${query.to ?? null})
        AND (${query.purpose ?? null} IS NULL OR COALESCE(purpose, 'other') = ${query.purpose ?? null})
        AND (${query.thread ?? null} IS NULL OR thread = ${query.thread ?? null})
        AND (${query.account ?? null} IS NULL OR account = ${query.account ?? null})
        AND (${search} = '' OR LOWER(model) LIKE ${like} ESCAPE '\\' OR LOWER(provider) LIKE ${like} ESCAPE '\\'
          OR LOWER(COALESCE(account, '')) LIKE ${like} ESCAPE '\\' OR LOWER(COALESCE(project, '')) LIKE ${like} ESCAPE '\\')`
    }
    const findRequests = (query: UsageRequestsQuery) =>
      sql`SELECT ${sql.literal(entryColumns)} FROM usage_entries
          WHERE ${requestFilter(query)} AND (${query.outcome ?? null} IS NULL OR outcome = ${query.outcome ?? null})
          ORDER BY at DESC, id DESC LIMIT ${query.limit ?? defaultRequestsLimit} OFFSET ${query.offset ?? 0}`.pipe(Effect.flatMap(decodeRows))
    const countOutcomes = (query: UsageRequestsQuery) =>
      sql`SELECT outcome, COUNT(*) AS "count" FROM usage_entries WHERE ${requestFilter(query)} GROUP BY outcome`.pipe(Effect.flatMap(decodeCounts))
    const narrowedBy = (read: UsageDashboardRead) =>
      sql`(${read.purpose ?? null} IS NULL OR COALESCE(purpose, 'other') = ${read.purpose ?? null})
        AND (${read.account ?? null} IS NULL OR account = ${read.account ?? null})`
    // The slot start on the reader's clock; `%` keeps the dividend's sign, so the remainder is taken twice to floor.
    const findSlots = (read: UsageDashboardRead) => {
      const local = sql`(at + ${read.offset})`
      return sql`SELECT ${local} - ((${local} % ${UsageDashboards.slotMs}) + ${UsageDashboards.slotMs}) % ${UsageDashboards.slotMs} - ${read.offset} AS "slot", at >= ${read.from} AS "current",
            model, provider, account, project, purpose, thread, MAX(at) AS "lastAt", COUNT(*) AS "requests",
            SUM(outcome = 'failed') AS "failures", SUM(1 - measured) AS "estimatedCalls", SUM(input_tokens) AS "inputTokens",
            SUM(cached_tokens) AS "cachedTokens", SUM(cache_write_tokens) AS "cacheWriteTokens", SUM(output_tokens) AS "outputTokens",
            SUM(cost_micros) AS "costMicros", ${sql.literal(causeSums)}
          FROM usage_entries WHERE at >= ${read.previousFrom} AND at < ${read.to} AND ${narrowedBy(read)}
          GROUP BY 1, 2, model, provider, account, project, purpose, thread`.pipe(
        Effect.flatMap(decodeSlots),
        Effect.map(rows => rows.map(slotOf)),
      )
    }
    // Nearest rank per bar, the integer form of `ceil(n * p)` the memory store uses.
    const findLatencies = (read: UsageDashboardRead) =>
      sql`WITH bars(start, lo, hi) AS (
            SELECT json_extract(value, '$.start'), json_extract(value, '$.from'), json_extract(value, '$.to') FROM json_each(${JSON.stringify(read.bars)})
          ),
          answered AS (
            SELECT bars.start AS start, ttft_ms, duration_ms FROM bars JOIN usage_entries ON at >= bars.lo AND at < bars.hi
            WHERE outcome = 'succeeded' AND ${narrowedBy(read)}
          ),
          ranked AS (
            SELECT start, 'ttft' AS metric, ttft_ms AS value, ROW_NUMBER() OVER (PARTITION BY start ORDER BY ttft_ms) AS rank,
              COUNT(*) OVER (PARTITION BY start) AS count FROM answered WHERE ttft_ms IS NOT NULL
            UNION ALL
            SELECT start, 'duration', duration_ms, ROW_NUMBER() OVER (PARTITION BY start ORDER BY duration_ms),
              COUNT(*) OVER (PARTITION BY start) FROM answered WHERE duration_ms IS NOT NULL
          )
          SELECT start, metric, MAX(CASE WHEN rank = (count * 50 + 99) / 100 THEN value END) AS "p50",
            MAX(CASE WHEN rank = (count * 90 + 99) / 100 THEN value END) AS "p90"
          FROM ranked GROUP BY start, metric`.pipe(Effect.flatMap(decodeLatencies))
    const insertEntry = (entry: UsageEntry) =>
      sql`INSERT INTO usage_entries (provider, model, participant, thread, account, project, input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens, model_calls, cost_micros, measured,
          purpose, outcome, duration_ms, ttft_ms, reason, at, run_id, cache_misses, output_ms)
        VALUES (${entry.provider}, ${entry.model}, ${entry.participant}, ${entry.thread ?? null}, ${entry.account}, ${entry.project}, ${entry.inputTokens}, ${entry.outputTokens},
          ${entry.cachedTokens}, ${entry.cacheWriteTokens}, ${entry.reasoningTokens}, ${entry.modelCalls ?? 1}, ${entry.costMicros}, ${entry.measured ? 1 : 0}, ${entry.purpose}, ${entry.outcome}, ${entry.durationMs},
          ${entry.ttftMs}, ${entry.reason}, ${entry.at}, ${entry.run ?? null}, ${entry.cacheMisses === undefined ? null : encodeCacheMisses(entry.cacheMisses)}, ${entry.outputMs ?? null})`

    return {
      dashboard: read => Effect.all({ slots: findSlots(read), latencies: findLatencies(read) }, { concurrency: 1 }).pipe(Effect.mapError(toStoreError)),
      requests: query =>
        Effect.all([findRequests(query), countOutcomes(query)], { concurrency: 1 }).pipe(
          Effect.map(([rows, counts]) => {
            const outcomes = { succeeded: 0, failed: 0, aborted: 0 }
            for (const count of counts) outcomes[count.outcome] = count.count
            return { requests: rows.map(entryOf), total: outcomes.succeeded + outcomes.failed + outcomes.aborted, outcomes }
          }),
          Effect.mapError(toStoreError),
        ),
      calls: query => findCalls(query).pipe(Effect.mapError(toStoreError)),
      timing: query =>
        findTiming(query).pipe(
          Effect.map(rows => rows[0] ?? { ttftCalls: 0, ttftMs: 0, outputMs: 0, outputTokens: 0 }),
          Effect.mapError(toStoreError),
        ),
      lastTurn: query =>
        findLastTurn(query).pipe(
          Effect.map(rows => rows[0] ?? { outputMs: 0, outputTokens: 0 }),
          Effect.mapError(toStoreError),
        ),
      append: (entry, once) =>
        once === undefined
          ? insertEntry(entry).pipe(Effect.as(true), Effect.mapError(toStoreError))
          : Effect.gen(function* () {
              // Write first: the transaction holds the lock before it reads, so a second process sees the name.
              const named = yield* sql`INSERT INTO usage_once (once) VALUES (${once}) ON CONFLICT DO NOTHING RETURNING 1`
              if (named.length === 0) return false
              yield* insertEntry(entry)

              return true
            }).pipe(sql.withTransaction, Effect.mapError(toStoreError)),
      importEntries: input =>
        Effect.gen(function* () {
          const known = yield* sql<{ readonly source_id: string }>`SELECT source_id FROM usage_entries WHERE source = ${input.source} AND source_id IS NOT NULL`
          const taken = new Set(known.map(row => row.source_id))
          // A pruned call left no source id behind: a day once pruned is closed, or a re-import would count its calls twice.
          const [pruned] = yield* sql<{ readonly until: number | null }>`SELECT (CAST(strftime('%s', MAX(day)) AS INTEGER) + 86400) * 1000 AS "until"
            FROM usage_archive_segments WHERE pruned_at IS NOT NULL`
          const closedUntil = pruned?.until ?? 0
          const fresh: Array<ImportedUsageEntry> = []
          for (const each of input.entries) {
            if (taken.has(each.sourceId) || each.entry.at < closedUntil) continue
            taken.add(each.sourceId)
            fresh.push(each)
          }
          if (input.dryRun === true) return { imported: fresh.length, skipped: input.entries.length - fresh.length }
          const tupleOf = (row: ImportedUsageEntry) =>
            sql`(${row.entry.provider}, ${row.entry.model}, ${row.entry.participant}, ${row.entry.thread ?? null}, ${row.entry.account}, ${row.entry.project},
              ${row.entry.inputTokens}, ${row.entry.outputTokens}, ${row.entry.cachedTokens}, ${row.entry.cacheWriteTokens}, ${row.entry.reasoningTokens},
              ${row.entry.costMicros}, ${row.entry.measured ? 1 : 0}, ${row.entry.purpose}, ${row.entry.outcome}, ${row.entry.durationMs}, ${row.entry.ttftMs},
              ${row.entry.reason}, ${row.entry.at}, ${input.source}, ${row.sourceId}, ${row.entry.outputMs ?? null})`
          yield* sql.withTransaction(
            Effect.forEach(
              chunkOf(fresh, 40),
              rows =>
                sql`INSERT INTO usage_entries (provider, model, participant, thread, account, project, input_tokens, output_tokens, cached_tokens, cache_write_tokens,
                  reasoning_tokens, cost_micros, measured, purpose, outcome, duration_ms, ttft_ms, reason, at, source, source_id, output_ms)
                VALUES ${sql.csv(rows.map(tupleOf))} ON CONFLICT DO NOTHING`,
            ),
          )

          return { imported: fresh.length, skipped: input.entries.length - fresh.length }
        }).pipe(Effect.mapError(toStoreError)),
      report: query =>
        Effect.suspend(() => {
          const thread = wholeThread(query)
          return thread === undefined ? findGroups(query) : findThreadTotals(thread)
        }).pipe(
          Effect.map(groups => ({ groups })),
          Effect.mapError(toStoreError),
        ),
    }
  }),
)
