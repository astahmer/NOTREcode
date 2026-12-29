import { Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import type { Fragment } from 'effect/sql/Statement'
import type { SqlError } from 'effect/sql/SqlError'
import { type Migration, migrate } from '@notrecode/storage'
import { CacheMisses, type UsageEntry, UsageGroup, UsageOutcome, UsagePurpose, UsageQuery, UsageStoreError } from '@notrecode/runtime-contracts/usage'
import type { UsageRequestsQuery } from './usage-contracts.ts'
import { usageArchiveMigrations } from './usage-archive.ts'
import { threadsShown } from './usage-cache-falls.ts'
import { readDashboard } from './usage-dashboard-sql.ts'
import { type SummedAs, UsageHours } from './usage-hours.ts'
import { modelKeySql } from './usage-model-key.ts'
import { UsageThreadSums } from './usage-thread-sums.ts'
import { UsageTurns } from './usage-turns.ts'
import { defaultRequestsLimit, inKeyOrder, type ImportedUsageEntry, type UsageSpeedSums, UsageStore, type UsageTimingSums } from './usage-store.ts'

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
]

const CacheMissesJson = Schema.fromJsonString(CacheMisses)
const encodeCacheMisses = Schema.encodeSync(CacheMissesJson)

/** What a report's group and a thread's timing add up. */
const groupSums = {
  calls: 'calls',
  modelCalls: 'model_calls',
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cachedTokens: 'cached_tokens',
  cacheWriteTokens: 'cache_write_tokens',
  reasoningTokens: 'reasoning_tokens',
  costMicros: 'cost_micros',
  estimatedCalls: 'estimated_calls',
} as const satisfies SummedAs
const timingSums = {
  ttftCalls: 'ttft_calls',
  ttftMs: 'ttft_ms',
  outputMs: 'output_ms',
  outputTokens: 'timed_output_tokens',
} as const satisfies SummedAs
/** What `usage.cacheFalls` adds up per day, model and thread: the model calls, the input and cached tokens, and each cause. */
const cacheSums = {
  modelCalls: 'model_calls',
  inputTokens: 'input_tokens',
  cachedTokens: 'cached_tokens',
  newText: 'missed_new_text',
  compaction: 'missed_compaction',
  expired: 'missed_expired',
  rewritten: 'missed_rewritten',
  firstCall: 'missed_first_call',
  switched: 'missed_switched',
  unclassified: 'missed_unclassified',
} as const satisfies SummedAs
interface CacheDayRow {
  readonly day: number
  readonly provider: string
  readonly model: string
  readonly thread: string | null
  readonly modelCalls: number
  readonly inputTokens: number
  readonly cachedTokens: number
  readonly newText: number
  readonly compaction: number
  readonly expired: number
  readonly rewritten: number
  readonly firstCall: number
  readonly switched: number
  readonly unclassified: number
}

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

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(EntryRow))

const UsageCallRow = Schema.Struct({
  run: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  provider: Schema.String,
  model: Schema.String,
  at: Schema.Number,
})

const groupColumns = {
  participant: 'participant',
  thread: 'thread',
  model: modelKeySql,
  provider: 'provider',
  account: 'account',
  project: 'project',
  run: 'run_id',
  // `hour` has no column: `at` cut to the hour's start, as text. Epoch milliseconds are 13 digits, so text order is time order.
  hour: 'CAST(at - at % 3600000 AS TEXT)',
} as const satisfies Readonly<Record<UsageQuery['groupBy'], string>>

const hourMs = 3_600_000

/** Whether a report asks for one thread's calls whole, which are kept added up. */
const isWholeThread = ({ groupBy, thread: _thread, ...filters }: UsageQuery) =>
  groupBy === 'thread' && Object.values(filters).every(filter => filter === undefined)

const uncounted = (before: number | undefined) => (before === undefined ? {} : { uncountedBefore: before })

const addGroups = (left: UsageGroup, right: UsageGroup): UsageGroup => ({
  key: left.key,
  calls: left.calls + right.calls,
  modelCalls: left.modelCalls + right.modelCalls,
  inputTokens: left.inputTokens + right.inputTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  cachedTokens: left.cachedTokens + right.cachedTokens,
  cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  reasoningTokens: left.reasoningTokens + right.reasoningTokens,
  costMicros: left.costMicros + right.costMicros,
  estimatedCalls: left.estimatedCalls + right.estimatedCalls,
})

const toStoreError = (error: { readonly message: string }) =>
  new UsageStoreError({ reason: `usage store query failed: ${error.message}. Check the SQL connection, or provide memoryUsageStore instead.` })

/** Splits a batch into statements under SQLite's 999-parameter default: 22 columns × 40 rows. */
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

    const withSql = Effect.provideService(SqlClient.SqlClient, sql)
    // Only the filters a query sets. `+` keeps a step on its hours: a column's index would read all its calls for each step.
    const namesOf = (query: UsageQuery) => [
      ...(query.participant === undefined ? [] : [sql`participant = ${query.participant}`]),
      ...(query.model === undefined ? [] : [sql`(model = ${query.model} OR ${sql.literal(modelKeySql)} = ${query.model})`]),
      ...(query.provider === undefined ? [] : [sql`+provider = ${query.provider}`]),
      ...(query.account === undefined ? [] : [sql`+account = ${query.account}`]),
      ...(query.project === undefined ? [] : [sql`+project = ${query.project}`]),
      ...(query.run === undefined ? [] : [sql`run_id = ${query.run}`]),
    ]
    /** Whether a report tells threads or participants apart, which the oldest archived hours cannot. */
    const needsNames = (query: UsageQuery) =>
      query.groupBy === 'thread' || query.groupBy === 'participant' || query.thread !== undefined || query.participant !== undefined
    const findGroups = Effect.fnUntraced(function* (query: UsageQuery) {
      const { from, to, thread } = query
      if (thread !== undefined && isWholeThread(query)) {
        const sums = yield* UsageThreadSums.ofThread<Omit<UsageGroup, 'key'>>(groupSums, thread)
        return sums === undefined || sums.calls === 0 ? [] : [{ key: thread, ...sums }]
      }
      const groups = new Map<string | null, UsageGroup>()
      const key = sql.literal(groupColumns[query.groupBy])
      const byRun = query.groupBy === 'run' || query.run !== undefined
      // An archived call names no run, and neither does an hour.
      yield* UsageHours.eachCall({ from, to, thread, single: byRun, archived: byRun ? 'none' : needsNames(query) ? 'named' : 'all' }, calls =>
        Effect.map(
          sql<UsageGroup>`SELECT ${key} AS "key", ${calls.sums(groupSums)} FROM ${calls.from}
            WHERE ${sql.and([calls.where, ...namesOf(query)])} GROUP BY 1`,
          rows => {
            for (const row of rows) {
              const group = groups.get(row.key)
              groups.set(row.key, group === undefined ? row : addGroups(group, row))
            }
          },
        ),
      )

      return inKeyOrder([...groups.values()])
    })
    /** Until when the calls a report asked for are left out of it, when some are. */
    const uncountedBefore = Effect.fnUntraced(function* (query: UsageQuery) {
      const { from, to, thread } = query
      const { participant: _participant, ...unnamed } = query
      if (query.run !== undefined) return undefined
      if (query.groupBy !== 'run' && !needsNames(query)) return undefined
      const last = yield* UsageHours.lastUnnamed({ from, to, where: sql.and(namesOf(unnamed)) })

      return query.groupBy === 'run' ? UsageHours.laterOf(last, yield* UsageHours.lastPruned({ from, to, thread, where: sql.and(namesOf(query)) })) : last
    })
    const findCalls = SqlSchema.findAll({
      Request: Schema.Struct({ thread: Schema.String, limit: Schema.Number }),
      Result: UsageCallRow,
      execute: query =>
        sql`SELECT run_id AS "run", account, provider, model, at FROM (
            SELECT run_id, account, provider, model, at, id FROM usage_entries WHERE thread = ${query.thread} ORDER BY at DESC, id DESC LIMIT ${query.limit}
          ) ORDER BY at ASC, id ASC`,
    })
    /**
     * The latest turn's calls alone, from the newest back to the last one of another turn: a turn of a long thread is a few
     * calls at the end of the thread's index, and no index knows the run.
     */
    const findLastTurn = (thread: string) => {
      const agentCall = sql`thread = ${thread} AND purpose = 'agent'`
      const newestRun = sql`(SELECT run_id FROM usage_entries WHERE ${agentCall} ORDER BY at DESC, id DESC LIMIT 1)`

      return sql<UsageSpeedSums>`SELECT COALESCE(SUM(CASE WHEN output_tokens > 0 THEN output_ms END), 0) AS "outputMs",
          COALESCE(SUM(CASE WHEN output_ms IS NOT NULL THEN output_tokens END), 0) AS "outputTokens"
        FROM usage_entries WHERE ${agentCall} AND run_id = ${newestRun}
          AND at >= COALESCE((SELECT at FROM usage_entries WHERE ${agentCall} AND run_id IS NOT ${newestRun} ORDER BY at DESC, id DESC LIMIT 1), 0)`
    }
    /** The request log's filters that a query names, period and thread aside. */
    const requestFilters = (query: UsageRequestsQuery) => {
      const search = query.search?.trim().toLowerCase() ?? ''
      const like = `%${search.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
      return [
        ...(query.purpose === undefined ? [] : [sql`COALESCE(purpose, 'other') = ${query.purpose}`]),
        ...(query.account === undefined ? [] : [sql`+account = ${query.account}`]),
        ...(search === ''
          ? []
          : [
              sql`(LOWER(model) LIKE ${like} ESCAPE '\\' OR LOWER(provider) LIKE ${like} ESCAPE '\\'
                OR LOWER(COALESCE(account, '')) LIKE ${like} ESCAPE '\\' OR LOWER(COALESCE(project, '')) LIKE ${like} ESCAPE '\\')`,
            ]),
      ]
    }
    /** How many calls of each hour the filters match, by outcome. */
    const countRequests = Effect.fnUntraced(function* (query: UsageRequestsQuery) {
      const outcomes = { succeeded: 0, failed: 0, aborted: 0 }
      const listed = new Map<number, number>()
      yield* UsageHours.eachCall({ from: query.from, to: query.to, thread: query.thread, archived: 'none' }, calls =>
        Effect.map(
          sql<{ readonly hour: number; readonly outcome: UsageEntry['outcome']; readonly count: number }>`SELECT at - at % ${hourMs} AS "hour", outcome,
              ${calls.sums({ count: 'calls' })} FROM ${calls.from} WHERE ${sql.and([calls.where, ...requestFilters(query)])} GROUP BY 1, 2`,
          rows => {
            for (const { hour, outcome, count } of rows) {
              outcomes[outcome] += count
              if (query.outcome === undefined || query.outcome === outcome) listed.set(hour, (listed.get(hour) ?? 0) + count)
            }
          },
        ),
      )

      return { outcomes, hours: [...listed].toSorted(([left], [right]) => right - left) }
    })
    /** One page, newest first: the counts say which hours hold it, so a far page skips the newer calls unread. */
    const findRequests = Effect.fnUntraced(function* (query: UsageRequestsQuery, hours: ReadonlyArray<readonly [hour: number, count: number]>) {
      const limit = query.limit ?? defaultRequestsLimit
      const page: Array<UsageEntry> = []
      let skipped = query.offset ?? 0
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- newest hour first, until the page is full
      for (const [hour, count] of hours) {
        if (page.length >= limit) break
        if (skipped >= count) {
          skipped -= count
          continue
        }
        const rows = yield* sql`SELECT ${sql.literal(entryColumns)} FROM usage_entries
          WHERE ${sql.and([
            ...(query.thread === undefined ? [] : [sql`thread = ${query.thread}`]),
            sql`at >= ${Math.max(hour, query.from ?? 0)}`,
            sql`at < ${Math.min(hour + hourMs, query.to ?? Number.MAX_SAFE_INTEGER)}`,
            ...requestFilters(query),
            ...(query.outcome === undefined ? [] : [sql`outcome = ${query.outcome}`]),
          ])}
          ORDER BY at DESC, id DESC LIMIT ${limit - page.length} OFFSET ${skipped}`
        page.push(...(yield* decodeRows(rows)).map(entryOf))
        skipped = 0
        yield* Effect.yieldNow
      }

      return page
    })
    /** Until when the calls the log would list are gone, when some are. */
    const unlistedBefore = Effect.fnUntraced(function* (query: UsageRequestsQuery) {
      const { from, to, thread } = query
      const where = sql.and(requestFilters(query))

      return UsageHours.laterOf(yield* UsageHours.lastPruned({ from, to, thread, where }), yield* UsageHours.lastUnnamed({ from, to, where }))
    })
    const insertEntry = (entry: UsageEntry) =>
      sql`INSERT INTO usage_entries (provider, model, participant, thread, account, project, input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens, model_calls, cost_micros, measured,
          purpose, outcome, duration_ms, ttft_ms, reason, at, run_id, cache_misses, output_ms)
        VALUES (${entry.provider}, ${entry.model}, ${entry.participant}, ${entry.thread ?? null}, ${entry.account}, ${entry.project}, ${entry.inputTokens}, ${entry.outputTokens},
          ${entry.cachedTokens}, ${entry.cacheWriteTokens}, ${entry.reasoningTokens}, ${entry.modelCalls ?? 1}, ${entry.costMicros}, ${entry.measured ? 1 : 0}, ${entry.purpose}, ${entry.outcome}, ${entry.durationMs},
          ${entry.ttftMs}, ${entry.reason}, ${entry.at}, ${entry.run ?? null}, ${entry.cacheMisses === undefined ? null : encodeCacheMisses(entry.cacheMisses)}, ${entry.outputMs ?? null})`

    return {
      dashboard: read => readDashboard(read).pipe(withSql, Effect.mapError(toStoreError)),
      cacheDays: query =>
        Effect.gen(function* () {
          // Rank after combining the hours and raw calls. A thread can lead across both without leading either.
          const sources: Array<Fragment> = []
          const model = sql.literal(modelKeySql)
          const today = Math.floor((query.to - 1) / 86_400_000) * 86_400_000
          yield* UsageHours.eachCall({ ...query, archived: 'all', together: true }, calls =>
            Effect.sync(() => {
              sources.push(sql`SELECT at - at % 86400000 AS day, provider, ${model} AS model,
                CASE WHEN at >= ${today} THEN thread END AS thread, ${calls.sums(cacheSums)}
                FROM ${calls.from} WHERE ${calls.where} GROUP BY 1, 2, 3, 4`)
            }),
          )
          // Keep the other threads' counts and causes in a single unnamed row per model and day.
          const sums = sql.literal(
            Object.keys(cacheSums)
              .map(name => `SUM("${name}") AS "${name}"`)
              .join(', '),
          )
          const rows = yield* sql<CacheDayRow>`WITH parts AS (${sql.join(' UNION ALL ', false)(sources)}),
            totals AS (SELECT day, provider, model, thread, ${sums} FROM parts GROUP BY 1, 2, 3, 4),
            ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY day, provider, model
              ORDER BY thread IS NULL, inputTokens - cachedTokens DESC, thread) AS place FROM totals)
            SELECT day, provider, model, CASE WHEN place <= ${threadsShown} THEN thread END AS thread, ${sums}
            FROM ranked GROUP BY 1, 2, 3, 4`

          return rows.map(row => ({
            day: row.day,
            provider: row.provider,
            model: row.model,
            thread: row.thread,
            modelCalls: row.modelCalls,
            inputTokens: row.inputTokens,
            cachedTokens: row.cachedTokens,
            misses: {
              newText: row.newText,
              compaction: row.compaction,
              expired: row.expired,
              rewritten: row.rewritten,
              firstCall: row.firstCall,
              switched: row.switched,
              unclassified: row.unclassified,
            },
          }))
        }).pipe(withSql, Effect.mapError(toStoreError)),
      requests: query =>
        Effect.gen(function* () {
          const { outcomes, hours } = yield* countRequests(query)
          const requests = yield* findRequests(query, hours)

          return { requests, total: outcomes.succeeded + outcomes.failed + outcomes.aborted, outcomes, ...uncounted(yield* unlistedBefore(query)) }
        }).pipe(withSql, Effect.mapError(toStoreError)),
      calls: query => findCalls(query).pipe(Effect.mapError(toStoreError)),
      timing: query =>
        UsageThreadSums.ofThread<UsageTimingSums>(timingSums, query.thread).pipe(
          withSql,
          Effect.map(sums => sums ?? { ttftCalls: 0, ttftMs: 0, outputMs: 0, outputTokens: 0 }),
          Effect.mapError(toStoreError),
        ),
      lastTurn: query =>
        findLastTurn(query.thread).pipe(
          Effect.map(rows => rows[0] ?? { outputMs: 0, outputTokens: 0 }),
          Effect.mapError(toStoreError),
        ),
      turns: thread => UsageTurns.sqlTurns(thread).pipe(withSql, Effect.mapError(toStoreError)),
      keepTurns: turns => UsageTurns.sqlKeep(turns).pipe(withSql, Effect.mapError(toStoreError)),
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
        Effect.gen(function* () {
          const groups = yield* findGroups(query)

          return { groups, ...uncounted(yield* uncountedBefore(query)) }
        }).pipe(withSql, Effect.mapError(toStoreError)),
    }
  }),
)
