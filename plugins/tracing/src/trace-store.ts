import { Host } from '@notrecode/host'
import { type Migration, migrate } from '@notrecode/storage'
import { OffThreadReadFailed, OffThreadReads } from '@notrecode/storage/off-thread-reads'
import { Array, Clock, Duration, Effect, Latch, Queue, Schema } from 'effect'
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
  {
    id: '006_trace_spans_append_only',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Span and trace ids are random, so each span dirtied its own page in every index over them, once arriving and once
      // leaving: six bytes in seven the spans wrote were index pages. The table holds its rows in the order
      // they ended; a read scans them, and a batch now writes only the pages it appends and frees.
      yield* sql`CREATE TABLE trace_spans_appended (
        id INTEGER PRIMARY KEY,
        span_id TEXT NOT NULL,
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
      yield* sql`INSERT INTO trace_spans_appended (id, span_id, trace_id, parent_span_id, name, status, start_us, end_us, attributes, operation_id, correlation_id, thread, run_id, plan_identity)
        SELECT id, span_id, trace_id, parent_span_id, name, status, start_us, end_us, attributes, operation_id, correlation_id, thread, run_id, plan_identity FROM trace_spans ORDER BY id`
      yield* sql`DROP TABLE trace_spans`
      yield* sql`ALTER TABLE trace_spans_appended RENAME TO trace_spans`
    }),
  },
  {
    id: '007_trace_callers',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Who calls each operation, by name: the participant and the work that made the call, with the time the calls took
      // and the slowest one. The spans that would tell are kept for an hour.
      yield* sql`CREATE TABLE trace_callers (
        hour INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        participant TEXT NOT NULL,
        via TEXT NOT NULL,
        calls INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        timed_us INTEGER NOT NULL,
        slowest_us INTEGER NOT NULL,
        slowest_at_us INTEGER NOT NULL,
        slowest_thread TEXT,
        PRIMARY KEY (hour, operation_id, participant, via)
      ) WITHOUT ROWID`
    }),
  },
  {
    id: '008_trace_spans_pid',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Empty for the spans an earlier build stores, also one still running on this database after the migration.
      yield* sql`ALTER TABLE trace_spans ADD COLUMN pid INTEGER`
    }),
  },
  {
    id: '009_trace_channels',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Calls per channel, beside the totals and the callers and not in their keys: there a channel would multiply every row.
      yield* sql`CREATE TABLE trace_channels (
        hour INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        calls INTEGER NOT NULL,
        PRIMARY KEY (hour, operation_id, channel)
      ) WITHOUT ROWID`
    }),
  },
]

export interface TraceStoreOptions {
  /** Spans kept at most; the oldest beyond it are deleted after each write. Default 100 000: a search reads them all. */
  readonly maxSpans?: number
  /** Spans older than this are deleted after each write, once every span stored before them is that old. Default 1 hour. */
  readonly maxAgeMillis?: number
  /** The newest spans age never deletes, so a quiet server still shows its last day. Default 5000, at most `maxSpans`. */
  readonly minSpans?: number
  /**
   * Hourly call totals per operation, caller kind and subject outlive the spans: `analytics.operations` and
   * `analytics.skills` read them for a month or a year the span window cannot hold. Default 400 days.
   */
  readonly maxTotalsAgeMillis?: number
  /**
   * Hourly duration summaries per operation outlive the spans too, so p50/p95 cover the calls the totals count, and so do
   * the channels its calls came in through. Default 30 days: a few rows per operation and hour.
   */
  readonly maxDurationsAgeMillis?: number
  /**
   * Hourly totals per named caller (participant and calling work), with their time and slowest call. Default 14 days:
   * they hold several rows per operation and hour, so they are kept for less time than the totals.
   */
  readonly maxCallersAgeMillis?: number
  /** Spans waiting for their write; beyond it new spans are dropped and counted. Default 4096. */
  readonly maxQueue?: number
  /** How long ended spans wait for a fuller batch; a read writes what waits first. Default 1000, 0 writes at once. */
  readonly writeIntervalMillis?: number
  /**
   * How long the hourly totals of written spans wait in memory before their upserts; an analytics read and the close
   * write them first, and a killed process loses at most this wait of them. Default 60000, 0 writes them with each batch.
   */
  readonly totalsIntervalMillis?: number
  /** Told when a write fails, when spans were dropped, and when writes work again. */
  readonly onOutcome?: (outcome: TraceStoreOutcome) => Effect.Effect<void>
}

export type TraceStoreOutcome =
  | { readonly _tag: 'Written'; readonly afterFailure: boolean }
  | { readonly _tag: 'Failed'; readonly error: string }
  | { readonly _tag: 'Dropped'; readonly spans: number }

/** Spans that end the wait early: a batch this large already shares its pages, and a burst must not fill the queue. */
const fullBatch = 512

/** Rows one write deletes at most, more than a write adds: a store far over its limits shrinks over a few writes. */
const deleteBatch = 2_000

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
const foldTotals = (totals: Map<string, HourlyTotal>, spans: ReadonlyArray<FinishedSpan>) => {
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
}

interface HourlyChannel {
  readonly hour: number
  readonly operationId: string
  readonly channel: string
  readonly calls: number
}

/** A batch's calls per channel. A call that came in through none is work a server does on its own: `background`. */
const foldChannels = (channels: Map<string, HourlyChannel>, spans: ReadonlyArray<FinishedSpan>) => {
  for (const span of spans) {
    const operationId = attributeOf(span.attributes, 'operation.id')
    if (operationId === null) continue
    const channel = attributeOf(span.attributes, 'channel') ?? 'background'
    const hour = Math.floor(Number(span.startTimeNanos / 1_000_000n) / hourMillis)
    const key = JSON.stringify([hour, operationId, channel])
    channels.set(key, { hour, operationId, channel, calls: (channels.get(key)?.calls ?? 0) + 1 })
  }
}

interface HourlyDurations {
  readonly hour: number
  readonly operationId: string
  readonly buckets: Record<string, number>
}

/** Each operation's timed calls of a batch, per hour, as bucket counts. A call cut short is counted, never timed. */
const foldDurations = (summaries: Map<string, HourlyDurations>, spans: ReadonlyArray<FinishedSpan>) => {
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
}

interface HourlyCaller {
  readonly hour: number
  readonly operationId: string
  readonly participant: string
  readonly via: string
  readonly calls: number
  readonly failures: number
  readonly timedUs: number
  readonly slowestUs: number
  readonly slowestAtUs: number
  readonly slowestThread: string | null
}

const maxCallerName = 80

/** An id inside a caller's name (a UUID, a hash, a long number): each would be its own row, and none says who called. */
const idInName = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{12,}|\d{5,}/gi

/** A caller's name with the ids in it replaced, so the rows per caller stay few. */
export const callerName = (text: string) => text.replace(idInName, '*').slice(0, maxCallerName)

/** What stands for the work that made a call when none was traced: the surface the call arrived on. */
export const surfaceName = (channel: string) => `from ${channel}`

/** The work a call was made from: the traced work, else the surface it arrived on, else the untraced work around it. */
const viaOfSpan = (span: FinishedSpan) => {
  const channel = attributeOf(span.attributes, 'channel')
  return callerName(span.parentName ?? (channel === null ? (span.outerName ?? '') : surfaceName(channel)))
}

/**
 * Each operation's calls of a batch per named caller: the participant, and the work the call was made from (`via`, `''`
 * when nothing is known of it). A call cut short is counted but adds no time, as in the duration summaries.
 */
const foldCallers = (callers: Map<string, HourlyCaller>, spans: ReadonlyArray<FinishedSpan>) => {
  for (const span of spans) {
    const operationId = attributeOf(span.attributes, 'operation.id')
    if (operationId === null) continue
    const startUs = Number(span.startTimeNanos / 1_000n)
    const hour = Math.floor(startUs / 1_000 / hourMillis)
    const participant = callerName(attributeOf(span.attributes, 'participant.id') ?? 'unknown')
    const via = viaOfSpan(span)
    const tookUs = span.attributes.has('exit.interrupted') ? 0 : Math.max(0, Number((span.endTimeNanos - span.startTimeNanos) / 1_000n))
    const key = JSON.stringify([hour, operationId, participant, via])
    const before = callers.get(key)
    const slowest =
      before === undefined || tookUs > before.slowestUs
        ? { slowestUs: tookUs, slowestAtUs: startUs, slowestThread: attributeOf(span.attributes, 'scope.thread') }
        : { slowestUs: before.slowestUs, slowestAtUs: before.slowestAtUs, slowestThread: before.slowestThread }
    callers.set(key, {
      hour,
      operationId,
      participant,
      via,
      calls: (before?.calls ?? 0) + 1,
      failures: (before?.failures ?? 0) + (span.status === 'error' ? 1 : 0),
      timedUs: (before?.timedUs ?? 0) + tookUs,
      ...slowest,
    })
  }
}

/**
 * The hourly rows of every span since the last write of the totals, folded in memory. Spans are written once a second,
 * and each upsert rewrites a page of each totals table, so the totals wait for `totalsIntervalMillis` instead.
 */
const makeFolded = () => ({
  totals: new Map<string, HourlyTotal>(),
  channels: new Map<string, HourlyChannel>(),
  durations: new Map<string, HourlyDurations>(),
  callers: new Map<string, HourlyCaller>(),
})

const SpanRow = Schema.Struct({
  spanId: Schema.String,
  traceId: Schema.String,
  parentSpanId: Schema.NullOr(Schema.String),
  name: Schema.String,
  status: Schema.Literals(['ok', 'error']),
  startUs: Schema.Number,
  endUs: Schema.Number,
  attributes: Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
  operationId: Schema.NullOr(Schema.String),
  correlationId: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  planIdentity: Schema.NullOr(Schema.String),
  pid: Schema.NullOr(Schema.Int),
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
  pid: Schema.NullOr(Schema.Int),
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

/** Without one of these every trace matches, and listing them first would only be a second pass over the table. */
const isFiltered = (query: typeof ListQuery.Type) =>
  [query.runId, query.thread, query.operation, query.correlationId, query.sinceUs].some(value => value !== null)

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
  pid: row.pid,
})

/** The greatest text, or null when every row has none, as SQL's `MAX` answers. */
const greatest = (values: ReadonlyArray<string | null>) =>
  values.reduce((most, value) => (most === null || (value !== null && value > most) ? value : most), null)

/** One trace as `list` sums it up, from its spans by start time: the first span without a parent names it, else the first. */
const summaryFrom = (rows: Array.NonEmptyReadonlyArray<SpanRow>): TraceSummary => {
  const head = rows.find(row => row.parentSpanId === null) ?? rows[0]

  return summaryOf({
    ...head,
    startUs: rows[0].startUs,
    endUs: rows.reduce((end, row) => Math.max(end, row.endUs), rows[0].endUs),
    spans: rows.length,
    errors: rows.filter(row => row.status === 'error').length,
    thread: greatest(rows.map(row => row.thread)),
    runId: greatest(rows.map(row => row.runId)),
  })
}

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

const toStoreError = (error: { readonly message: string }) =>
  new TraceStoreError({
    reason: `trace store query failed: ${error.message}`,
    ...(error instanceof OffThreadReadFailed ? { hint: error.hint } : {}),
  })

/**
 * The local trace store: a `SpanExporter` that queues ended spans and a scoped fiber that writes them to SQLite in
 * batches, then applies retention (`maxSpans`, `maxAgeMillis`). Spans are stored only when the tracing plugin runs,
 * so traces are inspectable (`traces.list`, `traces.get`, `runs.inspect`) without an external collector.
 */
export const makeTraceStore = Effect.fn('trace store make')(function* (options: TraceStoreOptions = {}) {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'observability-traces', migrations })
  const host = yield* Host
  // A runtime without processes (a worker) reports 0.
  const pid = host.pid === 0 ? null : host.pid
  const maxSpans = Math.max(1, options.maxSpans ?? 100_000)
  const minSpans = Math.min(maxSpans, Math.max(0, options.minSpans ?? 5_000))
  const maxAgeMillis = Math.max(1, options.maxAgeMillis ?? 3_600_000)
  const maxTotalsAgeMillis = Math.max(1, options.maxTotalsAgeMillis ?? 400 * 24 * 3_600_000)
  const maxDurationsAgeMillis = Math.max(1, options.maxDurationsAgeMillis ?? 30 * 24 * 3_600_000)
  const maxCallersAgeMillis = Math.max(1, options.maxCallersAgeMillis ?? 14 * 24 * 3_600_000)
  const pending = yield* Queue.dropping<FinishedSpan>(Math.max(1, options.maxQueue ?? 4_096))
  const report = options.onOutcome ?? (() => Effect.void)
  const interval = Duration.millis(Math.max(0, options.writeIntervalMillis ?? 1_000))
  const totalsInterval = Math.max(0, options.totalsIntervalMillis ?? 60_000)
  let folded = makeFolded()
  let totalsWrittenAt = yield* Clock.currentTimeMillis
  const wakeAt = Math.min(fullBatch, Math.max(1, Math.floor((options.maxQueue ?? 4_096) / 2)))
  const due = Latch.makeUnsafe(false)
  let failing = false
  let dropped = 0

  const insert = (span: FinishedSpan) =>
    sql`INSERT INTO trace_spans (span_id, trace_id, parent_span_id, name, status, start_us, end_us, attributes, operation_id, correlation_id, thread, run_id, plan_identity, pid)
        VALUES (${span.spanId}, ${span.traceId}, ${span.parentSpanId ?? null}, ${span.name}, ${span.status}, ${Number(span.startTimeNanos / 1_000n)}, ${Number(span.endTimeNanos / 1_000n)},
          ${JSON.stringify(boundedAttributes(span.attributes))}, ${attributeOf(span.attributes, 'operation.id')}, ${attributeOf(span.attributes, 'correlation.id')},
          ${attributeOf(span.attributes, 'scope.thread')}, ${attributeOf(span.attributes, 'run.id')}, ${attributeOf(span.attributes, 'plan.identity')}, ${pid})`

  const total = (row: HourlyTotal) =>
    sql`INSERT INTO trace_hourly (hour, operation_id, caller, subject, error_tag, calls, failures, last_us)
        VALUES (${row.hour}, ${row.operationId}, ${row.caller}, ${row.subject}, ${row.errorTag}, ${row.calls}, ${row.failures}, ${row.lastUs})
        ON CONFLICT (hour, operation_id, caller, subject, error_tag) DO UPDATE SET calls = calls + excluded.calls,
          failures = failures + excluded.failures, last_us = MAX(last_us, excluded.last_us)`

  const countChannel = (row: HourlyChannel) =>
    sql`INSERT INTO trace_channels (hour, operation_id, channel, calls) VALUES (${row.hour}, ${row.operationId}, ${row.channel}, ${row.calls})
        ON CONFLICT (hour, operation_id, channel) DO UPDATE SET calls = calls + excluded.calls`

  const summarize = (row: HourlyDurations) =>
    sql`INSERT INTO trace_durations (hour, operation_id, buckets) VALUES (${row.hour}, ${row.operationId}, ${JSON.stringify(row.buckets)})
        ON CONFLICT (hour, operation_id) DO UPDATE SET buckets = (
          SELECT json_group_object(key, calls) FROM (
            SELECT key, SUM(value) AS calls FROM (
              SELECT key, value FROM json_each(trace_durations.buckets) UNION ALL SELECT key, value FROM json_each(excluded.buckets)
            ) GROUP BY key
          )
        )`

  const countCaller = (row: HourlyCaller) =>
    sql`INSERT INTO trace_callers (hour, operation_id, participant, via, calls, failures, timed_us, slowest_us, slowest_at_us, slowest_thread)
        VALUES (${row.hour}, ${row.operationId}, ${row.participant}, ${row.via}, ${row.calls}, ${row.failures}, ${row.timedUs}, ${row.slowestUs}, ${row.slowestAtUs}, ${row.slowestThread})
        ON CONFLICT (hour, operation_id, participant, via) DO UPDATE SET calls = calls + excluded.calls, failures = failures + excluded.failures,
          timed_us = timed_us + excluded.timed_us,
          slowest_at_us = CASE WHEN excluded.slowest_us > slowest_us THEN excluded.slowest_at_us ELSE slowest_at_us END,
          slowest_thread = CASE WHEN excluded.slowest_us > slowest_us THEN excluded.slowest_thread ELSE slowest_thread END,
          slowest_us = MAX(slowest_us, excluded.slowest_us)`

  const retain = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    // Two subqueries: SQLite answers each from an end of the table, and MIN with MAX in one SELECT by reading it all.
    const [kept] = yield* sql<{
      readonly first: number | null
      readonly last: number | null
    }>`SELECT (SELECT MIN(id) FROM trace_spans) AS first, (SELECT MAX(id) FROM trace_spans) AS last`
    const first = kept?.first ?? 0
    const last = kept?.last ?? 0
    // Rows are in the order their spans ended, so the walk from the oldest stops at the first one young enough.
    const oldest = (now - maxAgeMillis) * 1_000
    const agedTo = Math.min(first + deleteBatch - 1, last - minSpans)
    if (agedTo >= first)
      yield* sql`DELETE FROM trace_spans WHERE id < COALESCE((SELECT id FROM trace_spans WHERE id <= ${agedTo} AND start_us >= ${oldest} ORDER BY id LIMIT 1), ${agedTo + 1})`
    yield* sql`DELETE FROM trace_spans WHERE id <= ${Math.min(first + deleteBatch - 1, last - maxSpans)}`
    yield* sql`DELETE FROM trace_hourly WHERE hour < ${Math.floor((now - maxTotalsAgeMillis) / hourMillis)}`
    yield* sql`DELETE FROM trace_durations WHERE hour < ${Math.floor((now - maxDurationsAgeMillis) / hourMillis)}`
    yield* sql`DELETE FROM trace_channels WHERE hour < ${Math.floor((now - maxDurationsAgeMillis) / hourMillis)}`
    yield* sql`DELETE FROM trace_callers WHERE hour < ${Math.floor((now - maxCallersAgeMillis) / hourMillis)}`
  })

  // The folded rows are taken before their upserts: a failed write loses them with its spans, never writes them twice.
  const writeTotals = Effect.gen(function* () {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `folded` is replaced before the upserts
    const taken = folded
    folded = makeFolded()
    totalsWrittenAt = yield* Clock.currentTimeMillis
    yield* Effect.forEach(taken.totals.values(), total, { discard: true })
    yield* Effect.forEach(taken.channels.values(), countChannel, { discard: true })
    yield* Effect.forEach(taken.durations.values(), summarize, { discard: true })
    yield* Effect.forEach(taken.callers.values(), countCaller, { discard: true })
  })

  const hasFolded = () => folded.totals.size + folded.channels.size + folded.durations.size + folded.callers.size > 0

  const totalsDue = Effect.map(Clock.currentTimeMillis, now => hasFolded() && now - totalsWrittenAt >= totalsInterval)

  const write = (spans: ReadonlyArray<FinishedSpan>, totalsNow: boolean) =>
    Effect.gen(function* () {
      if (spans.length > 0) {
        yield* Effect.forEach(spans, insert, { discard: true })
        foldTotals(folded.totals, spans)
        foldChannels(folded.channels, spans)
        foldDurations(folded.durations, spans)
        foldCallers(folded.callers, spans)
      }
      if ((totalsNow && hasFolded()) || (yield* totalsDue)) yield* writeTotals
      if (spans.length > 0) yield* retain
    })

  // The queue empties inside the transaction, and transactions run one at a time: a read that finds nothing waiting
  // has waited for the batch another fiber was writing. `totalsNow` also writes the totals still folded in memory.
  const flushWith = (totalsNow: boolean) => Effect.gen(function* () {
    if (dropped > 0) {
      const reported = report({ _tag: 'Dropped', spans: dropped })
      dropped = 0
      yield* reported
    }
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const spans = yield* Queue.clear(pending)
          if (spans.length > 0 || hasFolded()) yield* write(spans, totalsNow)

          return spans.length
        }),
      )
      .pipe(
        Effect.matchCauseEffect({
          onSuccess: written => {
            if (written === 0) return Effect.void
            const outcome = report({ _tag: 'Written', afterFailure: failing })
            failing = false
            return outcome
          },
          onFailure: cause => {
            failing = true
            return report({ _tag: 'Failed', error: String(cause).slice(0, 500) })
          },
        }),
      )
  }).pipe(Effect.uninterruptible)
  /** Writes every span and total still waiting: the close and the analytics reads. */
  const flush = flushWith(true)
  /** Writes the waiting spans; the totals only once their interval passed. */
  const flushSpans = flushWith(false)

  // Registered before the writer: finalizers run in reverse, so the writer stops first and this writes the rest.
  yield* Effect.addFinalizer(() => flush)
  // A commit writes every page it touches, so a span alone costs about 54 KB and one in a batch of 500 about 2.5 KB.
  // The spans stay in the queue while the batch fills: a read or the finalizer can write them meanwhile. A process that
  // is killed loses at most this wait; a failed span ends it, so the span that explains a crash is written at once.
  // With totals folded and no span coming, the loop still wakes when they are due, so a quiet server saves them too.
  const writeBatch = Effect.gen(function* () {
    if (hasFolded()) {
      const left = totalsWrittenAt + totalsInterval - (yield* Clock.currentTimeMillis)
      yield* Effect.raceFirst(Queue.peek(pending), Effect.sleep(Duration.millis(Math.max(0, left))))
    } else yield* Queue.peek(pending)
    if (Queue.sizeUnsafe(pending) > 0) yield* Effect.raceFirst(Effect.sleep(interval), due.await)
    due.closeUnsafe()
    yield* flushSpans
  })
  yield* Effect.forkScoped(Effect.forever(writeBatch))

  const columns = sql`span_id AS "spanId", trace_id AS "traceId", parent_span_id AS "parentSpanId", name, status, start_us AS "startUs", end_us AS "endUs", attributes,
    operation_id AS "operationId", correlation_id AS "correlationId", thread, run_id AS "runId", plan_identity AS "planIdentity", pid`
  const spansOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: SpanRow,
    // whole-table-read: spans have no index on purpose (migration 006), and are kept for an hour.
    execute: traceId => OffThreadReads.rows(sql, sql`SELECT ${columns} FROM trace_spans WHERE trace_id = ${traceId} ORDER BY start_us`),
  })
  const matched = (query: typeof ListQuery.Type) => sql`matched AS (
          SELECT DISTINCT trace_id FROM trace_spans
          WHERE (${query.runId} IS NULL OR run_id = ${query.runId})
            AND (${query.thread} IS NULL OR thread = ${query.thread})
            AND (${query.operation} IS NULL OR operation_id = ${query.operation})
            AND (${query.correlationId} IS NULL OR correlation_id = ${query.correlationId})
            AND (${query.sinceUs} IS NULL OR start_us >= ${query.sinceUs})
        ),`
  const summaries = SqlSchema.findAll({
    Request: ListQuery,
    Result: SummaryRow,
    // The traces are ranked and cut to the limit first; only then is each one's first span looked up. Ranking the spans
    // of every trace took 710 ms over 100,000 spans, this 219 ms (2026-12-24, m1 under load), and it holds the thread.
    // whole-table-read: spans have no index on purpose (migration 006), and are kept for an hour.
    execute: query =>
      OffThreadReads.rows(
        sql,
        sql`WITH ${isFiltered(query) ? matched(query) : sql``}
        totals AS MATERIALIZED (
          SELECT trace_id, MIN(start_us) AS start_us, MAX(end_us) AS end_us, COUNT(*) AS spans,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors, MAX(run_id) AS run_id, MAX(thread) AS thread
          FROM trace_spans ${isFiltered(query) ? sql`WHERE trace_id IN (SELECT trace_id FROM matched)` : sql``} GROUP BY trace_id
          HAVING (${query.errors ? 1 : 0} = 0 OR SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) > 0)
          ORDER BY start_us DESC LIMIT ${query.limit}
        ),
        heads AS (
          SELECT trace_id, name, operation_id, correlation_id, plan_identity, pid,
            ROW_NUMBER() OVER (PARTITION BY trace_id ORDER BY parent_span_id IS NOT NULL, start_us) AS position
          FROM trace_spans WHERE trace_id IN (SELECT trace_id FROM totals)
        )
        SELECT totals.trace_id AS "traceId", heads.name, heads.operation_id AS "operationId", totals.start_us AS "startUs", totals.end_us AS "endUs",
          totals.spans, totals.errors, heads.correlation_id AS "correlationId", totals.thread, totals.run_id AS "runId", heads.plan_identity AS "planIdentity", heads.pid
        FROM totals JOIN heads ON heads.trace_id = totals.trace_id AND heads.position = 1
        ORDER BY totals.start_us DESC`,
      ),
  })

  const list = (query: TraceListQuery) =>
    Effect.andThen(
      flushSpans,
      summaries({
        runId: query.runId ?? null,
        thread: query.thread ?? null,
        operation: query.operation ?? null,
        correlationId: query.correlationId ?? null,
        errors: query.errors ?? false,
        sinceUs: query.since === undefined ? null : query.since * 1_000,
        limit: query.limit ?? 50,
      }),
    ).pipe(
      Effect.map(rows => rows.map(summaryOf)),
      Effect.mapError(toStoreError),
    )

  const get = (traceId: string): Effect.Effect<TraceDetail, TraceStoreError | TraceNotFound> =>
    Effect.gen(function* () {
      yield* flushSpans
      const rows = yield* spansOf(traceId).pipe(Effect.mapError(toStoreError))
      if (!Array.isReadonlyArrayNonEmpty(rows)) return yield* new TraceNotFound({ traceId, message: `no stored trace ${traceId}` })

      // The spans have no index on their trace, so a second statement for the summary would walk the whole table again.
      return { ...summaryFrom(rows), tree: treeOf(rows) }
    })

  const exporter: SpanExporter = {
    export: span => {
      if (!Queue.offerUnsafe(pending, span)) dropped++
      if (span.status !== 'ok' || Queue.sizeUnsafe(pending) >= wakeAt) due.openUnsafe()
    },
  }
  return { exporter, list, get, flush }
})
