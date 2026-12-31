import { Since, sinceMillis } from '@notrecode/activity/contracts'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { OffThreadReadFailed, OffThreadReads } from '@notrecode/storage/off-thread-reads'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import { DurationBuckets } from './duration-buckets.ts'
import { TraceStoreError } from './traces-contracts.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * One named caller of an operation: the participant (`trigger:delegation-stalled`, `agent:claude-code`, `local` for
 * the process itself) and the work it called from (`from web` for a call that arrived there), `null` when nothing is known.
 */
const OperationCaller = Schema.Struct({
  caller: Schema.String,
  via: Schema.NullOr(Schema.String),
  calls: Count,
  failures: Count,
  totalMs: Schema.Number,
})

/** The slowest call one caller made of one operation in one hour: a call that lasts as long as its work is never one. */
const SlowCall = Schema.Struct({
  operationId: Schema.String,
  caller: Schema.String,
  via: Schema.NullOr(Schema.String),
  durationMs: Schema.Number,
  /** Epoch milliseconds. */
  startedAt: Count,
  thread: Schema.NullOr(Schema.String),
})

/**
 * One operation's row: how many times it ran in the window, how many of those runs failed with it, and how long it
 * took. Durations are milliseconds, nearest rank (the p95 of 20 calls is the slowest by construction), measured on the
 * stored spans of the calls themselves — a span carries identities and counts, never a payload, so neither does this.
 */
const OperationStats = Schema.Struct({
  operationId: Schema.String,
  /**
   * The plugin whose implementation serves it in the current generation. `null` when this generation does not declare
   * the operation at all: a narrowed boot loads only the plugins its own call needs, and a plugin that was uninstalled
   * since those spans were written is gone.
   */
  plugin: Schema.NullOr(Schema.String),
  calls: Count,
  failures: Count,
  /** `failures / calls`, `0` when it never ran. */
  failureRate: Schema.Number,
  /** Calls per caller kind (`agent`, `human`, `service`, …): who drives the operation. */
  callers: Schema.Record(Schema.String, Count),
  /**
   * Calls per channel they came in through (`web`, `cli`, `mcp`…, `background` for work a server does on its own), busiest
   * first. Kept 30 days and counted since the store records it, so an older window's channels add up to fewer than `calls`.
   */
  channels: Schema.Record(Schema.String, Count),
  /** Who calls it, by name, the first by the ranking asked for: 3, or 20 when `operation` names one. Empty before `callersSince`. */
  topCallers: Schema.Array(OperationCaller),
  /** Failures per error the calls ended with, most frequent first. */
  errors: Schema.Record(Schema.String, Count),
  /** Time its calls took together and its slowest call, since `callersSince`; `null` for an open-ended operation or before it. */
  totalMs: Schema.NullOr(Schema.Number),
  maxMs: Schema.NullOr(Schema.Number),
  /** `null` when none of the window's calls is still among the stored spans: the totals outlive them. */
  p50Ms: Schema.NullOr(Schema.Number),
  p95Ms: Schema.NullOr(Schema.Number),
  /**
   * JSON bytes of its answers, nearest rank per call, over the window's calls whose spans are still stored (the last hour,
   * or the newest spans): a longer window counts more calls than it sizes. `null` when none of them was measured.
   */
  bytesOut: Schema.NullOr(Count),
  p50Bytes: Schema.NullOr(Count),
  p95Bytes: Schema.NullOr(Count),
  /**
   * A stream, a subscription or a call that lasts as long as what it carries out (`runs.drive`): its durations measure
   * how long it was followed, not how long someone waited, so it ranks apart from the calls.
   */
  openEnded: Schema.Boolean,
})

/** An operation the current generation declares that no call reached in the window. */
const IdleOperation = Schema.Struct({ operationId: Schema.String, plugin: Schema.NullOr(Schema.String) })

const Ranking = Schema.Literals(['calls', 'failures', 'time', 'slowest'])
type Ranking = typeof Ranking.Type

const AnalyticsQuery = Schema.Struct({
  /** A period that ends now, instead of `since`. */
  last: Schema.optionalKey(Since).annotate({ description: 'Only the last 24h, 7d…, rounded down to the hour. `since` wins when both are set.' }),
  sort: Schema.optionalKey(Ranking).annotate({
    description: 'What ranks first: calls (default), failures, time (all calls together) or slowest (one call).',
  }),
  operation: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'Only this operation id, with up to 20 of its callers.' }),
  idle: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Also list the declared operations nobody called. Default false: only their count.' }),
  /** Epoch milliseconds, inclusive, rounded down to the hour: only calls that started since. */
  since: Schema.optionalKey(Count),
  /** Epoch milliseconds, exclusive: only calls that started before. */
  until: Schema.optionalKey(Count),
  /** Only the operations the plugin serves in the current generation. */
  plugin: Schema.optionalKey(Schema.String),
  /** How many of the totalled operations to answer. Default 20. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
})
type AnalyticsQuery = typeof AnalyticsQuery.Type

const AnalyticsAnswer = Schema.Struct({
  operations: Schema.Array(OperationStats),
  /** The slowest calls of the window over every operation asked for, at most 5. */
  slowest: Schema.Array(SlowCall),
  /** How many declared operations no call reached in the window: prune candidates, read next to `countedSince`. */
  idleCount: Count,
  /** Those operations, when `idle` asks for them. */
  idle: Schema.optionalKey(Schema.Array(IdleOperation)),
  /** Epoch milliseconds of the oldest hour the totals hold, `null` before the first call: an older window is unknown. */
  countedSince: Schema.NullOr(Count),
  /** The same for named callers, times and slowest calls, which are kept 14 days. */
  callersSince: Schema.NullOr(Count),
})

export const analyticsOperations = defineOperation({
  id: 'analytics.operations',
  kind: 'query',
  exposure: ['default'],
  description:
    'What this installation does most, over a period (`last: "24h"`): one row per operation with calls, failures, failure rate and the errors behind it, who calls it by name and from which work (`topCallers`), through which channel (`channels`: web, cli, mcp, background…), total, p50, p95 and slowest duration, answer size (stored spans only, about the last hour) and the plugin that serves it; plus the slowest single calls. Rank with `sort`: calls, failures, time or slowest; `operation` opens one operation. Use it instead of querying the database when something is called too often, fails or is slow. Never reads a payload. Needs the tracing plugin with its store.',
  input: AnalyticsQuery,
  output: AnalyticsAnswer,
  error: TraceStoreError,
})

/** The first operations one query totals, before `plugin` narrows and `limit` cuts: bounded, never the whole store. */
const maxOperations = 200

const hourMillis = 3_600_000

/** The hour bucket a window starts in: the totals are hourly, so a window starts on the hour. */
const hourOf = (since: number | undefined) => (since === undefined ? null : Math.floor(since / hourMillis))
const untilHourOf = (until: number | undefined) => (until === undefined ? null : Math.ceil(until / hourMillis))

/** A span's seconds the way a person reads them: microseconds to milliseconds, to the microsecond. */
const toMs = (micros: number | null) => (micros === null ? null : Math.round(micros) / 1_000)

/** A contribution id is `<plugin>/<name>`; the plugin that serves an operation is the one its winning impl belongs to. */
const owningPlugin = (contribution: string) => contribution.slice(0, contribution.lastIndexOf('/'))

/**
 * The plugin a stored operation id belongs to now: the live generation answers it, so a plugin loaded (or unloaded)
 * after those spans were written is reported as it stands, and an operation nothing declares any more gets `null`
 * instead of failing the report.
 */
const pluginFor = (kernel: KernelShape, invocation: Invocation, operationId: string) =>
  kernel.operation(operationId).pipe(
    Effect.flatMap(operation => kernel.explain(operation, invocation)),
    Effect.map(plan => owningPlugin(plan.impl.winner)),
    Effect.orElseSucceed((): string | null => null),
  )

const callersShown = 3
const callersShownForOne = 20
const slowestShown = 5
/** Slow calls read before `plugin` narrows them. */
const slowestRead = 100

const TotalsRequest = Schema.Struct({
  sort: Ranking,
  operation: Schema.NullOr(Schema.String),
  sinceHour: Schema.NullOr(Schema.Number),
  untilHour: Schema.NullOr(Schema.Number),
  sinceUs: Schema.NullOr(Schema.Number),
  untilUs: Schema.NullOr(Schema.Number),
  rows: Schema.Int,
  /** Their interrupted calls still time how long they were followed; every other operation's measure a wait cut short. */
  openEnded: Schema.Array(Schema.String),
})

const TotalsRow = Schema.Struct({
  operationId: Schema.String,
  /** The stored spans that time a call in the window: when fewer than the summaries count, the summaries answer. */
  timed: Schema.Number,
  calls: Schema.Number,
  failures: Schema.Number,
  callers: Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number)),
  totalUs: Schema.NullOr(Schema.Number),
  maxUs: Schema.NullOr(Schema.Number),
  p50Us: Schema.NullOr(Schema.Number),
  p95Us: Schema.NullOr(Schema.Number),
  bytesOut: Schema.NullOr(Schema.Number),
  p50Bytes: Schema.NullOr(Schema.Number),
  p95Bytes: Schema.NullOr(Schema.Number),
})

const WindowRequest = Schema.Struct({ sinceHour: Schema.NullOr(Schema.Number), untilHour: Schema.NullOr(Schema.Number) })

const CallerRow = Schema.Struct({
  operationId: Schema.String,
  caller: Schema.String,
  via: Schema.String,
  calls: Schema.Number,
  failures: Schema.Number,
  timedUs: Schema.Number,
  slowestUs: Schema.Number,
})

const SlowRow = Schema.Struct({
  operationId: Schema.String,
  caller: Schema.String,
  via: Schema.String,
  slowestUs: Schema.Number,
  startUs: Schema.Number,
  thread: Schema.NullOr(Schema.String),
})

const ChannelRow = Schema.Struct({ operationId: Schema.String, channel: Schema.String, calls: Schema.Number })

const ErrorRow = Schema.Struct({ operationId: Schema.String, errorTag: Schema.String, failures: Schema.Number })

/** What a caller weighs in the ranking asked for, so the first caller is the one behind the operation's place. */
const weightOf = (sort: Ranking, row: typeof CallerRow.Type) => ({ calls: row.calls, failures: row.failures, time: row.timedUs, slowest: row.slowestUs })[sort]

const viaOf = (via: string) => (via === '' ? null : via)

const BucketRow = Schema.Struct({ operationId: Schema.String, bucket: Schema.Number, calls: Schema.Number })

/** p50/p95 by nearest rank over an operation's merged hourly buckets, each the bucket's ceiling. */
const bucketRanks = (buckets: ReadonlyArray<readonly [number, number]>) => {
  const total = buckets.reduce((sum, [, calls]) => sum + calls, 0)
  return {
    timed: total,
    p50Us: DurationBuckets.rankedUs(buckets, Math.floor((total + 1) / 2)),
    p95Us: DurationBuckets.rankedUs(buckets, Math.floor((95 * total + 99) / 100)),
  }
}

const SeenRow = Schema.Struct({ operationId: Schema.String })
const OldestRow = Schema.Struct({ hour: Schema.NullOr(Schema.Number) })

const storeError = (error: { readonly message: string }) =>
  new TraceStoreError({
    reason: `trace store query failed: ${error.message}`,
    ...(error instanceof OffThreadReadFailed ? { hint: error.hint } : {}),
  })

/** The oldest hour the named callers hold, as epoch milliseconds: what `callersSince` answers. */
const callersSinceOf = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOne({ Request: Schema.Void, Result: OldestRow, execute: () => OffThreadReads.rows(sql, sql`SELECT MIN(hour) AS hour FROM trace_callers`) })(
    undefined,
  ).pipe(
    Effect.map(row => (row.hour === null ? null : row.hour * hourMillis)),
    Effect.mapError(storeError),
  )

/** The oldest hour the totals hold, as epoch milliseconds: what `countedSince` answers. */
const countedSinceOf = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOne({ Request: Schema.Void, Result: OldestRow, execute: () => OffThreadReads.rows(sql, sql`SELECT MIN(hour) AS hour FROM trace_hourly`) })(
    undefined,
  ).pipe(
    Effect.map(row => (row.hour === null ? null : row.hour * hourMillis)),
    Effect.mapError(storeError),
  )

/**
 * `analytics.operations`: the trace store read as statistics. Calls, failures and callers come from the hourly totals,
 * which outlive the spans; channels from the hourly rows per channel; named callers, total time and the slowest calls from the hourly rows per caller; p50 and p95 from
 * the hourly duration buckets, or from the spans when they still hold every call; sizes only from the spans still stored. The live generation names the plugin behind each one and the operations
 * nothing called. `sql` is the store's own client, captured by the plugin's setup. A wide window walks every stored span, so
 * each statement asks for the reader beside the server (`OffThreadReads`).
 */
export const operationAnalytics =
  (sql: SqlClient.SqlClient) =>
  (input: AnalyticsQuery): Effect.Effect<typeof AnalyticsAnswer.Type, TraceStoreError, Kernel> => {
    const totals = SqlSchema.findAll({
      Request: TotalsRequest,
      Result: TotalsRow,
      execute: query =>
        OffThreadReads.rows(
          sql,
          sql`WITH counted AS (
          SELECT operation_id, caller, SUM(calls) AS calls, SUM(failures) AS failures
          FROM trace_hourly WHERE (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
            AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
            AND (${query.operation} IS NULL OR operation_id = ${query.operation})
          GROUP BY operation_id, caller
        ),
        spent AS (
          SELECT operation_id, SUM(timed_us) AS total_us, MAX(slowest_us) AS max_us
          FROM trace_callers WHERE (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
            AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
            AND operation_id NOT IN ${sql.in(query.openEnded)}
          GROUP BY operation_id
        ),
        grouped AS (
          SELECT operation_id, SUM(calls) AS calls, SUM(failures) AS failures, json_group_object(caller, calls) AS callers
          FROM counted GROUP BY operation_id
        ),
        tallies AS (
          SELECT grouped.*, spent.total_us, spent.max_us,
            CASE ${query.sort} WHEN 'failures' THEN grouped.failures WHEN 'time' THEN spent.total_us WHEN 'slowest' THEN spent.max_us ELSE grouped.calls END AS weight
          FROM grouped LEFT JOIN spent ON spent.operation_id = grouped.operation_id
          ORDER BY weight DESC, grouped.calls DESC, grouped.operation_id ASC LIMIT ${query.rows}
        ),
        spans AS (
          SELECT operation_id, MAX(0, end_us - start_us) AS duration_us,
            CAST(json_extract(attributes, '$."output.bytes"') AS INTEGER) AS bytes,
            json_extract(attributes, '$."exit.interrupted"') IS 'true' AND operation_id NOT IN ${sql.in(query.openEnded)} AS cut
          FROM trace_spans
          WHERE operation_id IN (SELECT operation_id FROM tallies) AND (${query.sinceUs} IS NULL OR start_us >= ${query.sinceUs})
            AND (${query.untilUs} IS NULL OR start_us < ${query.untilUs})
        ),
        measured AS (SELECT operation_id, SUM(bytes) AS bytes_out FROM spans GROUP BY operation_id),
        ranked AS (
          SELECT operation_id, duration_us,
            ROW_NUMBER() OVER (PARTITION BY operation_id ORDER BY duration_us) AS position,
            COUNT(*) OVER (PARTITION BY operation_id) AS total
          FROM spans WHERE NOT cut
        ),
        sized AS (
          SELECT operation_id, bytes,
            ROW_NUMBER() OVER (PARTITION BY operation_id ORDER BY bytes) AS position,
            COUNT(*) OVER (PARTITION BY operation_id) AS total
          FROM spans WHERE bytes IS NOT NULL
        )
        SELECT tallies.operation_id AS "operationId", tallies.calls, tallies.failures, tallies.callers,
          tallies.total_us AS "totalUs", tallies.max_us AS "maxUs",
          (SELECT bytes_out FROM measured WHERE measured.operation_id = tallies.operation_id) AS "bytesOut",
          (SELECT bytes FROM sized WHERE sized.operation_id = tallies.operation_id AND sized.position = (sized.total + 1) / 2) AS "p50Bytes",
          (SELECT bytes FROM sized WHERE sized.operation_id = tallies.operation_id AND sized.position = (95 * sized.total + 99) / 100) AS "p95Bytes",
          (SELECT duration_us FROM ranked WHERE ranked.operation_id = tallies.operation_id AND ranked.position = (ranked.total + 1) / 2) AS "p50Us",
          (SELECT duration_us FROM ranked WHERE ranked.operation_id = tallies.operation_id AND ranked.position = (95 * ranked.total + 99) / 100) AS "p95Us",
          (SELECT COUNT(*) FROM ranked WHERE ranked.operation_id = tallies.operation_id) AS timed
        FROM tallies ORDER BY tallies.weight DESC, tallies.calls DESC, tallies.operation_id ASC`,
        ),
    })
    const callersOf = SqlSchema.findAll({
      Request: Schema.Struct({ ...WindowRequest.fields, operations: Schema.Array(Schema.String) }),
      Result: CallerRow,
      execute: query =>
        OffThreadReads.rows(
          sql,
          sql`SELECT operation_id AS "operationId", participant AS caller, via, SUM(calls) AS calls, SUM(failures) AS failures,
          SUM(timed_us) AS "timedUs", MAX(slowest_us) AS "slowestUs"
        FROM trace_callers
        WHERE operation_id IN ${sql.in(query.operations)} AND (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
          AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
        GROUP BY operation_id, participant, via ORDER BY calls DESC, participant ASC, via ASC`,
        ),
    })
    const errorsOf = SqlSchema.findAll({
      Request: Schema.Struct({ ...WindowRequest.fields, operations: Schema.Array(Schema.String) }),
      Result: ErrorRow,
      execute: query =>
        OffThreadReads.rows(
          sql,
          sql`SELECT operation_id AS "operationId", CASE error_tag WHEN '' THEN 'unknown' ELSE error_tag END AS "errorTag", SUM(failures) AS failures
        FROM trace_hourly
        WHERE failures > 0 AND operation_id IN ${sql.in(query.operations)} AND (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
          AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
        GROUP BY 1, 2 ORDER BY 3 DESC, 2 ASC`,
        ),
    })
    const slowCalls = SqlSchema.findAll({
      Request: Schema.Struct({
        ...WindowRequest.fields,
        operation: Schema.NullOr(Schema.String),
        openEnded: Schema.Array(Schema.String),
        rows: Schema.Int,
      }),
      Result: SlowRow,
      execute: query =>
        OffThreadReads.rows(
          sql,
          sql`SELECT operation_id AS "operationId", participant AS caller, via, slowest_us AS "slowestUs", slowest_at_us AS "startUs",
          slowest_thread AS thread
        FROM trace_callers
        WHERE slowest_us > 0 AND (${query.operation} IS NULL OR operation_id = ${query.operation}) AND operation_id NOT IN ${sql.in(query.openEnded)}
          AND (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour}) AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
        ORDER BY slowest_us DESC, slowest_at_us DESC LIMIT ${query.rows}`,
        ),
    })
    const durations = SqlSchema.findAll({
      Request: Schema.Struct({ sinceHour: Schema.NullOr(Schema.Number), untilHour: Schema.NullOr(Schema.Number), operations: Schema.Array(Schema.String) }),
      Result: BucketRow,
      execute: query =>
        OffThreadReads.rows(
          sql,
          sql`SELECT operation_id AS "operationId", CAST(part.key AS INTEGER) AS bucket, SUM(part.value) AS calls
        FROM trace_durations, json_each(trace_durations.buckets) part
        WHERE operation_id IN ${sql.in(query.operations)} AND (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
          AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
        GROUP BY operation_id, bucket`,
        ),
    })
    // Busiest first, so a row's record lists its channels in that order. The hours are a plain range, so the table's key finds them.
    const channelsOf = SqlSchema.findAll({
      Request: Schema.Struct({ ...WindowRequest.fields, operations: Schema.Array(Schema.String) }),
      Result: ChannelRow,
      execute: query => sql`SELECT operation_id AS "operationId", channel, SUM(calls) AS calls FROM trace_channels
        WHERE operation_id IN ${sql.in(query.operations)} AND hour >= ${query.sinceHour ?? Number.MIN_SAFE_INTEGER} AND hour < ${query.untilHour ?? Number.MAX_SAFE_INTEGER}
        GROUP BY operation_id, channel ORDER BY calls DESC, channel ASC`,
    })
    const seen = SqlSchema.findAll({
      Request: Schema.Struct({ sinceHour: Schema.NullOr(Schema.Number), untilHour: Schema.NullOr(Schema.Number) }),
      Result: SeenRow,
      execute: window =>
        OffThreadReads.rows(
          sql,
          sql`SELECT DISTINCT operation_id AS "operationId" FROM trace_hourly
        WHERE (${window.sinceHour} IS NULL OR hour >= ${window.sinceHour}) AND (${window.untilHour} IS NULL OR hour < ${window.untilHour})`,
        ),
    })
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      const now = yield* Clock.currentTimeMillis
      const lastMillis = input.last === undefined ? undefined : Option.getOrUndefined(sinceMillis(input.last))
      const since = input.since ?? (lastMillis === undefined ? undefined : Math.max(0, now - lastMillis))
      const sort = input.sort ?? 'calls'
      const sinceHour = hourOf(since)
      const untilHour = untilHourOf(input.until)
      const window = { sinceHour, untilHour }
      const declaredOperations = yield* kernel.operations
      const openEnded = new Set(
        declaredOperations
          .filter(operation => operation.kind === 'stream' || operation.kind === 'subscription' || operation.openEnded === true)
          .map(operation => operation.id),
      )
      const operation = input.operation ?? null
      const [totalled, slow, called, countedSince, callersSince] = yield* Effect.all([
        totals({
          sort,
          operation,
          openEnded: [...openEnded],
          sinceHour,
          untilHour,
          sinceUs: since === undefined ? null : since * 1_000,
          untilUs: input.until === undefined ? null : input.until * 1_000,
          rows: maxOperations,
        }).pipe(Effect.mapError(storeError)),
        slowCalls({ ...window, operation, openEnded: [...openEnded], rows: slowestRead }).pipe(Effect.mapError(storeError)),
        seen(window).pipe(Effect.mapError(storeError)),
        countedSinceOf(sql),
        callersSinceOf(sql),
      ])

      // Naming the plugin behind an operation compiles its plan, so only the rows answered are named unless `plugin` filters.
      const servedBy = <Row extends { readonly operationId: string }>(list: ReadonlyArray<Row>, limit: number) =>
        Effect.gen(function* () {
          const named = yield* Effect.forEach(input.plugin === undefined ? list.slice(0, limit) : list, row =>
            Effect.map(pluginFor(kernel, invocation, row.operationId), plugin => ({ row, plugin })),
          )

          return (input.plugin === undefined ? named : named.filter(entry => entry.plugin === input.plugin)).slice(0, limit)
        })

      const rows = yield* servedBy(totalled, input.limit ?? 20)
      const operations = rows.map(entry => entry.row.operationId)
      const [bucketRows, callerRows, errorRows, channelRows] =
        operations.length === 0
          ? [[], [], [], []]
          : yield* Effect.all([
              durations({ ...window, operations }),
              callersOf({ ...window, operations }),
              errorsOf({ ...window, operations }),
              channelsOf({ ...window, operations }),
            ]).pipe(Effect.mapError(storeError))
      const bucketsOf = Map.groupBy(bucketRows, row => row.operationId)
      const callersByOperation = Map.groupBy(callerRows, row => row.operationId)
      const errorsByOperation = Map.groupBy(errorRows, row => row.operationId)
      const channelsByOperation = Map.groupBy(channelRows, row => row.operationId)
      const ranksOf = (row: typeof TotalsRow.Type) => {
        const summarized = bucketRanks((bucketsOf.get(row.operationId) ?? []).map((bucket): readonly [number, number] => [bucket.bucket, bucket.calls]))
        return summarized.timed > row.timed ? summarized : row
      }
      const topCallersOf = (operationId: string) =>
        (callersByOperation.get(operationId) ?? [])
          .toSorted((left, right) => weightOf(sort, right) - weightOf(sort, left))
          .slice(0, operation === null ? callersShown : callersShownForOne)
          .map(row => ({ caller: row.caller, via: viaOf(row.via), calls: row.calls, failures: row.failures, totalMs: row.timedUs / 1_000 }))

      const reached = new Set(called.map(row => row.operationId))
      const unreached = declaredOperations
        .filter(declared => !reached.has(declared.id))
        .map(declared => ({ operationId: declared.id }))
        .toSorted((left, right) => left.operationId.localeCompare(right.operationId))
      const idle = input.idle === true || input.plugin !== undefined ? yield* servedBy(unreached, unreached.length) : undefined
      const slowest = yield* servedBy(slow, slowestShown)

      return {
        operations: rows.map(({ row, plugin }) => {
          const ranks = ranksOf(row)
          return {
            operationId: row.operationId,
            plugin,
            calls: row.calls,
            failures: row.failures,
            failureRate: row.calls === 0 ? 0 : row.failures / row.calls,
            callers: row.callers,
            channels: Object.fromEntries((channelsByOperation.get(row.operationId) ?? []).map(entry => [entry.channel, entry.calls])),
            topCallers: topCallersOf(row.operationId),
            errors: Object.fromEntries((errorsByOperation.get(row.operationId) ?? []).map(error => [error.errorTag, error.failures])),
            totalMs: toMs(row.totalUs),
            maxMs: toMs(row.maxUs),
            p50Ms: toMs(ranks.p50Us),
            p95Ms: toMs(ranks.p95Us),
            bytesOut: row.bytesOut,
            p50Bytes: row.p50Bytes,
            p95Bytes: row.p95Bytes,
            openEnded: openEnded.has(row.operationId),
          }
        }),
        slowest: slowest.map(({ row }) => ({
          operationId: row.operationId,
          caller: row.caller,
          via: viaOf(row.via),
          durationMs: row.slowestUs / 1_000,
          startedAt: Math.floor(row.startUs / 1_000),
          thread: row.thread,
        })),
        idleCount: idle?.length ?? unreached.length,
        ...(input.idle === true && idle !== undefined ? { idle: idle.map(({ row, plugin }) => ({ operationId: row.operationId, plugin })) } : {}),
        countedSince,
        callersSince,
      }
    })
  }

/**
 * One skill's row: how often it was loaded in the window, how many of those loads an agent made rather than a person,
 * how many failed, and when it was last loaded. A load is a `skills.loaded` call, which names the skill and nothing
 * else: no instructions, no path.
 */
const SkillStats = Schema.Struct({
  skill: Schema.String,
  loads: Count,
  /** Loads an agent made (a tool call that opened the skill), rather than a person's `/skill` or `@skill:`. */
  byAgents: Count,
  failures: Count,
  /** Epoch milliseconds of the last load. */
  lastLoadedAt: Count,
})

const SkillsQuery = Schema.Struct({
  /** Epoch milliseconds, inclusive, rounded down to the hour: only loads that started since. */
  since: Schema.optionalKey(Count),
  /** Epoch milliseconds, exclusive, rounded up to the hour: only loads that started before. */
  until: Schema.optionalKey(Count),
  /** How many of the totalled skills to answer. Default 20. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
})
type SkillsQuery = typeof SkillsQuery.Type

const SkillsAnswer = Schema.Struct({
  skills: Schema.Array(SkillStats),
  /** Epoch milliseconds of the oldest hour the totals hold, `null` before the first call: an older window is unknown. */
  countedSince: Schema.NullOr(Count),
})

export const analyticsSkills = defineOperation({
  id: 'analytics.skills',
  kind: 'query',
  exposure: ['default'],
  description:
    "Which skills were loaded, from every part of NOTREcode that runs (a Skill tool call, a read of a SKILL.md, skills.get, or a person's /skill), most loaded first: loads, how many by an agent rather than a person, failures and the last load, plus since when loads are counted. Never reads a payload. Needs the tracing plugin with its store.",
  input: SkillsQuery,
  output: SkillsAnswer,
  error: TraceStoreError,
})

/** The operation one skill load is recorded as: the skills plugin owns it, this plugin only reads its totals. */
const skillLoadOperation = 'skills.loaded'

const SkillRequest = Schema.Struct({ sinceHour: Schema.NullOr(Schema.Number), untilHour: Schema.NullOr(Schema.Number), limit: Schema.Int })

const SkillRow = Schema.Struct({
  skill: Schema.String,
  loads: Schema.Number,
  byAgents: Schema.Number,
  failures: Schema.Number,
  lastUs: Schema.Number,
})

/**
 * `analytics.skills`: the hourly totals of `skills.loaded`, split by the skill each load names. A load a person made is
 * not counted as one by an agent. `sql` is the store's own client, captured by the plugin's setup.
 */
export const skillAnalytics =
  (sql: SqlClient.SqlClient) =>
  (input: SkillsQuery): Effect.Effect<typeof SkillsAnswer.Type, TraceStoreError> => {
    const totals = SqlSchema.findAll({
      Request: SkillRequest,
      Result: SkillRow,
      execute: query =>
        OffThreadReads.rows(
          sql,
          sql`SELECT subject AS skill, SUM(calls) AS loads,
          SUM(CASE WHEN caller = 'human' THEN 0 ELSE calls END) AS "byAgents", SUM(failures) AS failures, MAX(last_us) AS "lastUs"
        FROM trace_hourly
        WHERE operation_id = ${skillLoadOperation} AND subject != '' AND (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
          AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
        GROUP BY subject ORDER BY loads DESC, skill ASC LIMIT ${query.limit}`,
        ),
    })
    return Effect.all([
      totals({ sinceHour: hourOf(input.since), untilHour: untilHourOf(input.until), limit: input.limit ?? 20 }).pipe(Effect.mapError(storeError)),
      countedSinceOf(sql),
    ]).pipe(
      Effect.map(([rows, countedSince]) => ({
        skills: rows.map(row => ({
          skill: row.skill,
          loads: row.loads,
          byAgents: row.byAgents,
          failures: row.failures,
          lastLoadedAt: Math.floor(row.lastUs / 1_000),
        })),
        countedSince,
      })),
    )
  }
