import { type Migration, migrate } from '@notrecode/storage'
import { Clock, Effect, Queue, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import { DurationBuckets } from './duration-buckets.ts'
import type { FinishedSpan, SpanExporter } from './tracer-exporter.ts'
import { type TraceDetail, TraceNotFound, type TraceSpan, TraceStoreError, type TraceSummary } from './traces-contracts.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001_trace_spans',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE trace_spans (
        id INTEGER PRIMARY KEY,
        span_id TEXT NOT NULL UNIQUE,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        start_us INTEGER NOT NULL,
        end_us INTEGER NOT NULL,
        attributes TEXT NOT NULL,
        operation_id TEXT,
        correlation_id TEXT,
        thread TEXT,
        run_id TEXT,
        plan_identity TEXT
      )`
      yield* sql`CREATE INDEX trace_spans_trace ON trace_spans (trace_id, start_us)`
      yield* sql`CREATE INDEX trace_spans_start ON trace_spans (start_us)`
      yield* sql`CREATE INDEX trace_spans_run ON trace_spans (run_id) WHERE run_id IS NOT NULL`
    }),
  },
  {
    id: '002_trace_hourly',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE trace_hourly (
        hour INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        caller TEXT NOT NULL,
        subject TEXT NOT NULL,
        calls INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        last_us INTEGER NOT NULL,
        PRIMARY KEY (hour, operation_id, caller, subject)
      ) WITHOUT ROWID`
    }),
  },
  {
    id: '003_trace_durations',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // One row per operation and hour; `buckets` maps a quarter-octave duration bucket to its calls (duration-buckets.ts).
      yield* sql`CREATE TABLE trace_durations (
        hour INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        buckets TEXT NOT NULL,
        PRIMARY KEY (hour, operation_id)
      ) WITHOUT ROWID`
    }),
  },
  {
    id: '004_trace_hourly_error_tag',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Failures split by the error they ended with, so why calls failed outlives the span window; '' for a success.
      yield* sql`CREATE TABLE trace_hourly_tagged (
        hour INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        caller TEXT NOT NULL,
        subject TEXT NOT NULL,
        error_tag TEXT NOT NULL,
        calls INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        last_us INTEGER NOT NULL,
        PRIMARY KEY (hour, operation_id, caller, subject, error_tag)
      ) WITHOUT ROWID`
      yield* sql`INSERT INTO trace_hourly_tagged (hour, operation_id, caller, subject, error_tag, calls, failures, last_us)
        SELECT hour, operation_id, caller, subject, '', calls, failures, last_us FROM trace_hourly`
      yield* sql`DROP TABLE trace_hourly`
      yield* sql`ALTER TABLE trace_hourly_tagged RENAME TO trace_hourly`
    }),
  },
  {
    id: '005_trace_hourly_error_tag_key',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // The upsert names every natural-key column in its conflict target; a table an older generation or a restored
      // ledger left on the pre-004 key rejects that statement at prepare time, so the physical key is checked and rebuilt.
      const columns = yield* sql<{ readonly name: string; readonly pk: number }>`PRAGMA table_info(trace_hourly)`
      const key = columns
        .filter(column => column.pk > 0)
        .toSorted((left, right) => left.pk - right.pk)
        .map(column => column.name)
      const expected = ['hour', 'operation_id', 'caller', 'subject', 'error_tag']
      if (key.length === expected.length && expected.every((name, index) => key[index] === name)) return
      const hasErrorTag = columns.some(column => column.name === 'error_tag')
      yield* sql`CREATE TABLE trace_hourly_rekeyed (
        hour INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        caller TEXT NOT NULL,
        subject TEXT NOT NULL,
        error_tag TEXT NOT NULL,
        calls INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        last_us INTEGER NOT NULL,
        PRIMARY KEY (hour, operation_id, caller, subject, error_tag)
      ) WITHOUT ROWID`
      if (hasErrorTag)
        yield* sql`INSERT INTO trace_hourly_rekeyed (hour, operation_id, caller, subject, error_tag, calls, failures, last_us)
          SELECT hour, operation_id, caller, subject, error_tag, calls, failures, last_us FROM trace_hourly`
      if (!hasErrorTag)
        yield* sql`INSERT INTO trace_hourly_rekeyed (hour, operation_id, caller, subject, error_tag, calls, failures, last_us)
          SELECT hour, operation_id, caller, subject, '', calls, failures, last_us FROM trace_hourly`
      yield* sql`DROP TABLE trace_hourly`
      yield* sql`ALTER TABLE trace_hourly_rekeyed RENAME TO trace_hourly`
    }),
  },
]

export interface TraceStoreOptions {
  /** Spans kept; the oldest beyond it are deleted after each write. Default 20 000. */
  readonly maxSpans?: number
  /** Spans older than this are deleted after each write. Default 7 days. */
  readonly maxAgeMillis?: number
  /**
   * Hourly call totals per operation, caller kind and subject outlive the spans: `analytics.operations` and
   * `analytics.skills` read them for a month or a year the span window cannot hold. Default 400 days.
   */
  readonly maxTotalsAgeMillis?: number
  /**
   * Hourly duration summaries per operation outlive the spans too, so p50/p95 cover the calls the totals count. Default
   * 30 days: one row per operation and hour.
   */
  readonly maxDurationsAgeMillis?: number
  /** Spans waiting for their write; beyond it new spans are dropped and counted. Default 4096. */
  readonly maxQueue?: number
  /** Told when a write fails, when spans were dropped, and when writes work again. */
  readonly onOutcome?: (outcome: TraceStoreOutcome) => Effect.Effect<void>
}

export type TraceStoreOutcome =
  | { readonly _tag: 'Written'; readonly afterFailure: boolean }
  | { readonly _tag: 'Failed'; readonly error: string }
  | { readonly _tag: 'Dropped'; readonly spans: number }

const maxAttributes = 32
const maxValue = 256

const isString = Schema.is(Schema.String)
const isNumber = Schema.is(Schema.Number)
const isBoolean = Schema.is(Schema.Boolean)
const isBigInt = Schema.is(Schema.BigInt)

/**
 * The boundary where a span attribute value becomes text: primitives render as themselves (a `bigint` count included),
 * anything else as its JSON.
 */
const formatAttributeText = (value: unknown): string => {
  if (isString(value)) return value
  if (isNumber(value) || isBoolean(value) || isBigInt(value)) return String(value)
  return JSON.stringify(value) ?? String(value)
}

/** Identities and counts only, bounded: the tracing plugin never puts payloads in a span, and this keeps it so. */
const boundedAttributes = (attributes: ReadonlyMap<string, unknown>) => {
  const out: Record<string, string> = {}
  for (const [key, value] of [...attributes].slice(0, maxAttributes)) {
    const rendered = formatAttributeText(value)
    out[key] = rendered.length > maxValue ? `${rendered.slice(0, maxValue - 1)}…` : rendered
  }
  return out
}

const attributeOf = (attributes: ReadonlyMap<string, unknown>, key: string) => {
  const value = attributes.get(key)
  return isString(value) ? value : null
}

const hourMillis = 3_600_000

interface HourlyTotal {
  readonly hour: number
  readonly operationId: string
  readonly caller: string
  readonly subject: string
  readonly errorTag: string
  readonly calls: number
  readonly failures: number
  readonly lastUs: number
}

/**
 * One batch of operation spans folded into hourly totals before they are written, so a busy hour is one upsert per
 * operation and caller. `usage.caller` overrides the participant kind for an operation that records on someone's behalf
 * (a skill load an agent made shows up in a person's post), and `usage.subject` splits one operation's totals by the
 * one identity it names (the skill a load loaded); both are names, never payloads.
 */
const hourlyTotals = (spans: ReadonlyArray<FinishedSpan>): ReadonlyArray<HourlyTotal> => {
  const totals = new Map<string, HourlyTotal>()
  for (const span of spans) {
    const operationId = attributeOf(span.attributes, 'operation.id')
    if (operationId === null) continue
    const startUs = Number(span.startTimeNanos / 1_000n)
    const hour = Math.floor(startUs / 1_000 / hourMillis)
    const caller = attributeOf(span.attributes, 'usage.caller') ?? attributeOf(span.attributes, 'participant.kind') ?? 'unknown'
    const subject = attributeOf(span.attributes, 'usage.subject') ?? ''
    const failed = span.status === 'error' ? 1 : 0
    const errorTag = failed === 1 ? (attributeOf(span.attributes, 'exit.error') ?? 'unknown') : ''
    const key = JSON.stringify([hour, operationId, caller, subject, errorTag])
    const before = totals.get(key)
    totals.set(key, {
      hour,
      operationId,
      caller,
      subject,
      errorTag,
      calls: (before?.calls ?? 0) + 1,
      failures: (before?.failures ?? 0) + failed,
      lastUs: before === undefined ? startUs : Math.max(before.lastUs, startUs),
    })
  }
  return [...totals.values()]
}

interface HourlyDurations {
  readonly hour: number
  readonly operationId: string
  readonly buckets: Record<string, number>
}

/** Each operation's timed calls of a batch, per hour, as bucket counts. A call cut short is counted, never timed. */
const hourlyDurations = (spans: ReadonlyArray<FinishedSpan>): ReadonlyArray<HourlyDurations> => {
  const summaries = new Map<string, HourlyDurations>()
  for (const span of spans) {
    const operationId = attributeOf(span.attributes, 'operation.id')
    if (operationId === null || span.attributes.has('exit.interrupted')) continue
    const startUs = Number(span.startTimeNanos / 1_000n)
    const hour = Math.floor(startUs / 1_000 / hourMillis)
    const key = JSON.stringify([hour, operationId])
    const summary = summaries.get(key) ?? { hour, operationId, buckets: {} }
    const bucket = String(DurationBuckets.bucketOf(Math.max(0, Number((span.endTimeNanos - span.startTimeNanos) / 1_000n))))
    summary.buckets[bucket] = (summary.buckets[bucket] ?? 0) + 1
    summaries.set(key, summary)
  }
  return [...summaries.values()]
}

const SpanRow = Schema.Struct({
  spanId: Schema.String,
  traceId: Schema.String,
  parentSpanId: Schema.NullOr(Schema.String),
  name: Schema.String,
  status: Schema.Literals(['ok', 'error']),
  startUs: Schema.Number,
  endUs: Schema.Number,
  attributes: Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
})
type SpanRow = typeof SpanRow.Type

const SummaryRow = Schema.Struct({
  traceId: Schema.String,
  name: Schema.String,
  operationId: Schema.NullOr(Schema.String),
  startUs: Schema.Number,
  endUs: Schema.Number,
  spans: Schema.Number,
  errors: Schema.Number,
  correlationId: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  planIdentity: Schema.NullOr(Schema.String),
})
type SummaryRow = typeof SummaryRow.Type

const ListQuery = Schema.Struct({
  runId: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  operation: Schema.NullOr(Schema.String),
  correlationId: Schema.NullOr(Schema.String),
  errors: Schema.Boolean,
  sinceUs: Schema.NullOr(Schema.Number),
  limit: Schema.Int,
})

export interface TraceListQuery {
  readonly runId?: string | undefined
  readonly thread?: string | undefined
  readonly operation?: string | undefined
  readonly correlationId?: string | undefined
  readonly errors?: boolean | undefined
  readonly since?: number | undefined
  readonly limit?: number | undefined
}

const ms = (micros: number) => Math.round(micros / 1_000)
const durationMs = (startUs: number, endUs: number) => Math.max(0, endUs - startUs) / 1_000

const summaryOf = (row: SummaryRow): TraceSummary => ({
  traceId: row.traceId,
  name: row.name,
  operationId: row.operationId,
  startedAt: ms(row.startUs),
  durationMs: durationMs(row.startUs, row.endUs),
  spans: row.spans,
  errors: row.errors,
  correlationId: row.correlationId,
  thread: row.thread,
  runId: row.runId,
  planIdentity: row.planIdentity,
})

/** Depth-first, children by start time; a span whose parent was not stored (retention, another tracer) is a root. */
const treeOf = (rows: ReadonlyArray<SpanRow>): ReadonlyArray<TraceSpan> => {
  const ids = new Set(rows.map(row => row.spanId))
  const ordered = rows.toSorted((left, right) => left.startUs - right.startUs)
  const children = new Map<string | null, Array<SpanRow>>()
  for (const row of ordered) {
    const parent = row.parentSpanId !== null && ids.has(row.parentSpanId) ? row.parentSpanId : null
    children.set(parent, [...(children.get(parent) ?? []), row])
  }
  const start = ordered[0]?.startUs ?? 0
  const out: Array<TraceSpan> = []
  const visit = (parent: string | null, depth: number) => {
    for (const row of children.get(parent) ?? []) {
      out.push({
        spanId: row.spanId,
        parentSpanId: row.parentSpanId,
        name: row.name,
        status: row.status,
        startedAt: ms(row.startUs),
        offsetMs: (row.startUs - start) / 1_000,
        durationMs: durationMs(row.startUs, row.endUs),
        depth,
        indent: '  '.repeat(depth),
        attributes: row.attributes,
      })
      visit(row.spanId, depth + 1)
    }
  }
  visit(null, 0)
  return out
}

const toStoreError = (error: { readonly message: string }) => new TraceStoreError({ reason: `trace store query failed: ${error.message}` })

/**
 * The local trace store: a `SpanExporter` that queues ended spans and a scoped fiber that writes them to SQLite in
 * batches, then applies retention (`maxSpans`, `maxAgeMillis`). Spans are stored only when the tracing plugin runs,
 * so traces are inspectable (`traces.list`, `traces.get`, `runs.inspect`) without an external collector.
 */
export const makeTraceStore = Effect.fn('trace store make')(function* (options: TraceStoreOptions = {}) {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'observability-traces', migrations })
  const maxSpans = Math.max(1, options.maxSpans ?? 5_000)
  const maxAgeMillis = Math.max(1, options.maxAgeMillis ?? 7 * 24 * 3_600_000)
  const maxTotalsAgeMillis = Math.max(1, options.maxTotalsAgeMillis ?? 400 * 24 * 3_600_000)
  const maxDurationsAgeMillis = Math.max(1, options.maxDurationsAgeMillis ?? 30 * 24 * 3_600_000)
  const pending = yield* Queue.dropping<FinishedSpan>(Math.max(1, options.maxQueue ?? 4_096))
  const report = options.onOutcome ?? (() => Effect.void)
  let failing = false
  let dropped = 0

  const insert = (span: FinishedSpan) =>
    sql`INSERT OR REPLACE INTO trace_spans (span_id, trace_id, parent_span_id, name, status, start_us, end_us, attributes, operation_id, correlation_id, thread, run_id, plan_identity)
        VALUES (${span.spanId}, ${span.traceId}, ${span.parentSpanId ?? null}, ${span.name}, ${span.status}, ${Number(span.startTimeNanos / 1_000n)}, ${Number(span.endTimeNanos / 1_000n)},
          ${JSON.stringify(boundedAttributes(span.attributes))}, ${attributeOf(span.attributes, 'operation.id')}, ${attributeOf(span.attributes, 'correlation.id')},
          ${attributeOf(span.attributes, 'scope.thread')}, ${attributeOf(span.attributes, 'run.id')}, ${attributeOf(span.attributes, 'plan.identity')})`

  const total = (row: HourlyTotal) =>
    sql`INSERT INTO trace_hourly (hour, operation_id, caller, subject, error_tag, calls, failures, last_us)
        VALUES (${row.hour}, ${row.operationId}, ${row.caller}, ${row.subject}, ${row.errorTag}, ${row.calls}, ${row.failures}, ${row.lastUs})
        ON CONFLICT (hour, operation_id, caller, subject, error_tag) DO UPDATE SET calls = calls + excluded.calls,
          failures = failures + excluded.failures, last_us = MAX(last_us, excluded.last_us)`

  const summarize = (row: HourlyDurations) =>
    sql`INSERT INTO trace_durations (hour, operation_id, buckets) VALUES (${row.hour}, ${row.operationId}, ${JSON.stringify(row.buckets)})
        ON CONFLICT (hour, operation_id) DO UPDATE SET buckets = (
          SELECT json_group_object(key, calls) FROM (
            SELECT key, SUM(value) AS calls FROM (
              SELECT key, value FROM json_each(trace_durations.buckets) UNION ALL SELECT key, value FROM json_each(excluded.buckets)
            ) GROUP BY key
          )
        )`

  const retain = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* sql`DELETE FROM trace_spans WHERE start_us < ${(now - maxAgeMillis) * 1_000}`
    yield* sql`DELETE FROM trace_spans WHERE id <= (SELECT MAX(id) FROM trace_spans) - ${maxSpans}`
    yield* sql`DELETE FROM trace_hourly WHERE hour < ${Math.floor((now - maxTotalsAgeMillis) / hourMillis)}`
    yield* sql`DELETE FROM trace_durations WHERE hour < ${Math.floor((now - maxDurationsAgeMillis) / hourMillis)}`
  })

  const write = (spans: ReadonlyArray<FinishedSpan>) =>
    Effect.gen(function* () {
      if (dropped > 0) {
        const reported = report({ _tag: 'Dropped', spans: dropped })
        dropped = 0
        yield* reported
      }
      if (spans.length === 0) return
      const writes = Effect.all(
        [
          Effect.forEach(spans, insert, { discard: true }),
          Effect.forEach(hourlyTotals(spans), total, { discard: true }),
          Effect.forEach(hourlyDurations(spans), summarize, { discard: true }),
        ],
        { discard: true },
      )
      yield* sql.withTransaction(Effect.andThen(writes, retain)).pipe(
        Effect.matchCauseEffect({
          onSuccess: () => {
            const written = report({ _tag: 'Written', afterFailure: failing })
            failing = false
            return written
          },
          onFailure: cause => {
            failing = true
            return report({ _tag: 'Failed', error: String(cause).slice(0, 500) })
          },
        }),
      )
    }).pipe(Effect.uninterruptible)

  // Registered before the writer: finalizers run in reverse, so the writer stops first and this writes the rest.
  yield* Effect.addFinalizer(() => Effect.flatMap(Queue.clear(pending), write))
  yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.takeAll(pending), write)))

  const columns = sql`span_id AS "spanId", trace_id AS "traceId", parent_span_id AS "parentSpanId", name, status, start_us AS "startUs", end_us AS "endUs", attributes`
  const spansOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: SpanRow,
    execute: traceId => sql`SELECT ${columns} FROM trace_spans WHERE trace_id = ${traceId} ORDER BY start_us`,
  })
  const summaries = SqlSchema.findAll({
    Request: ListQuery,
    Result: SummaryRow,
    execute: query => sql`WITH matched AS (
          SELECT DISTINCT trace_id FROM trace_spans
          WHERE (${query.runId} IS NULL OR run_id = ${query.runId})
            AND (${query.thread} IS NULL OR thread = ${query.thread})
            AND (${query.operation} IS NULL OR operation_id = ${query.operation})
            AND (${query.correlationId} IS NULL OR correlation_id = ${query.correlationId})
            AND (${query.sinceUs} IS NULL OR start_us >= ${query.sinceUs})
        ),
        totals AS (
          SELECT trace_id, MIN(start_us) AS start_us, MAX(end_us) AS end_us, COUNT(*) AS spans,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors, MAX(run_id) AS run_id, MAX(thread) AS thread
          FROM trace_spans WHERE trace_id IN (SELECT trace_id FROM matched) GROUP BY trace_id
        ),
        heads AS (
          SELECT trace_id, name, operation_id, correlation_id, plan_identity,
            ROW_NUMBER() OVER (PARTITION BY trace_id ORDER BY parent_span_id IS NOT NULL, start_us) AS position
          FROM trace_spans WHERE trace_id IN (SELECT trace_id FROM matched)
        )
        SELECT totals.trace_id AS "traceId", heads.name, heads.operation_id AS "operationId", totals.start_us AS "startUs", totals.end_us AS "endUs",
          totals.spans, totals.errors, heads.correlation_id AS "correlationId", totals.thread, totals.run_id AS "runId", heads.plan_identity AS "planIdentity"
        FROM totals JOIN heads ON heads.trace_id = totals.trace_id AND heads.position = 1
        WHERE (${query.errors ? 1 : 0} = 0 OR totals.errors > 0)
        ORDER BY totals.start_us DESC LIMIT ${query.limit}`,
  })

  const summaryOne = SqlSchema.findAll({
    Request: Schema.String,
    Result: SummaryRow,
    execute:
      traceId => sql`SELECT trace_id AS "traceId", name, operation_id AS "operationId", MIN(start_us) OVER () AS "startUs", MAX(end_us) OVER () AS "endUs",
          COUNT(*) OVER () AS spans, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) OVER () AS errors, correlation_id AS "correlationId",
          MAX(thread) OVER () AS thread, MAX(run_id) OVER () AS "runId", plan_identity AS "planIdentity"
        FROM trace_spans WHERE trace_id = ${traceId} ORDER BY parent_span_id IS NOT NULL, start_us LIMIT 1`,
  })

  const list = (query: TraceListQuery) =>
    summaries({
      runId: query.runId ?? null,
      thread: query.thread ?? null,
      operation: query.operation ?? null,
      correlationId: query.correlationId ?? null,
      errors: query.errors ?? false,
      sinceUs: query.since === undefined ? null : query.since * 1_000,
      limit: query.limit ?? 50,
    }).pipe(
      Effect.map(rows => rows.map(summaryOf)),
      Effect.mapError(toStoreError),
    )

  const get = (traceId: string): Effect.Effect<TraceDetail, TraceStoreError | TraceNotFound> =>
    Effect.gen(function* () {
      const rows = yield* spansOf(traceId).pipe(Effect.mapError(toStoreError))
      if (rows.length === 0) return yield* new TraceNotFound({ traceId, message: `no stored trace ${traceId}` })
      const [summary] = yield* summaryOne(traceId).pipe(Effect.mapError(toStoreError))
      if (summary === undefined) return yield* new TraceNotFound({ traceId, message: `no stored trace ${traceId}` })

      return { ...summaryOf(summary), tree: treeOf(rows) }
    })

  const exporter: SpanExporter = {
    export: span => {
      if (!Queue.offerUnsafe(pending, span)) dropped++
    },
  }
  return { exporter, list, get }
})
