import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import { DurationBuckets } from './duration-buckets.ts'
import { TraceStoreError } from './traces-contracts.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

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
  /** `null` when none of the window's calls is still among the stored spans: the totals outlive them. */
  p50Ms: Schema.NullOr(Schema.Number),
  p95Ms: Schema.NullOr(Schema.Number),
  /** JSON bytes its answers sent in the window, nearest rank per call; `null` when no call in it was measured. */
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

const AnalyticsQuery = Schema.Struct({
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
  /** Declared operations no call reached in the window: prune candidates, read next to `countedSince`. */
  idle: Schema.Array(IdleOperation),
  /** Epoch milliseconds of the oldest hour the totals hold, `null` before the first call: an older window is unknown. */
  countedSince: Schema.NullOr(Count),
})

export const analyticsOperations = defineOperation({
  id: 'analytics.operations',
  kind: 'query',
  exposure: ['default'],
  description:
    'Usage per operation from the local trace store, busiest first: calls, failures, failure rate, calls per caller kind (agent, human, service…), p50 and p95 duration and JSON bytes out while the spans are kept, and the plugin that serves each one today. Also lists the declared operations no call reached in the window (`idle`) and since when calls are counted (`countedSince`). Bounded to the 200 busiest operations and never reads a payload. Needs the tracing plugin with its store.',
  input: AnalyticsQuery,
  output: AnalyticsAnswer,
  error: TraceStoreError,
})

/** The busiest operations one query totals, before `plugin` narrows and `limit` cuts: bounded, never the whole store. */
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

const TotalsRequest = Schema.Struct({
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
  p50Us: Schema.NullOr(Schema.Number),
  p95Us: Schema.NullOr(Schema.Number),
  bytesOut: Schema.NullOr(Schema.Number),
  p50Bytes: Schema.NullOr(Schema.Number),
  p95Bytes: Schema.NullOr(Schema.Number),
})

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

const storeError = (error: { readonly message: string }) => new TraceStoreError({ reason: `trace store query failed: ${error.message}` })

/** The oldest hour the totals hold, as epoch milliseconds: what `countedSince` answers. */
const countedSinceOf = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOne({ Request: Schema.Void, Result: OldestRow, execute: () => sql`SELECT MIN(hour) AS hour FROM trace_hourly` })(undefined).pipe(
    Effect.map(row => (row.hour === null ? null : row.hour * hourMillis)),
    Effect.mapError(storeError),
  )

/**
 * `analytics.operations`: the trace store read as statistics. Calls, failures and callers come from the hourly totals,
 * which outlive the spans; durations and sizes come from the spans still stored (nearest rank, so the numbers are the
 * calls' own and never an interpolation). The live generation names the plugin behind each one and the operations
 * nothing called. `sql` is the store's own client, captured by the plugin's setup.
 */
export const operationAnalytics =
  (sql: SqlClient.SqlClient) =>
  (input: AnalyticsQuery): Effect.Effect<typeof AnalyticsAnswer.Type, TraceStoreError, Kernel> => {
    const totals = SqlSchema.findAll({
      Request: TotalsRequest,
      Result: TotalsRow,
      execute: query => sql`WITH counted AS (
          SELECT operation_id, caller, SUM(calls) AS calls, SUM(failures) AS failures
          FROM trace_hourly WHERE (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
            AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
          GROUP BY operation_id, caller
        ),
        tallies AS (
          SELECT operation_id, SUM(calls) AS calls, SUM(failures) AS failures, json_group_object(caller, calls) AS callers
          FROM counted GROUP BY operation_id ORDER BY calls DESC, operation_id ASC LIMIT ${query.rows}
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
          (SELECT bytes_out FROM measured WHERE measured.operation_id = tallies.operation_id) AS "bytesOut",
          (SELECT bytes FROM sized WHERE sized.operation_id = tallies.operation_id AND sized.position = (sized.total + 1) / 2) AS "p50Bytes",
          (SELECT bytes FROM sized WHERE sized.operation_id = tallies.operation_id AND sized.position = (95 * sized.total + 99) / 100) AS "p95Bytes",
          (SELECT duration_us FROM ranked WHERE ranked.operation_id = tallies.operation_id AND ranked.position = (ranked.total + 1) / 2) AS "p50Us",
          (SELECT duration_us FROM ranked WHERE ranked.operation_id = tallies.operation_id AND ranked.position = (95 * ranked.total + 99) / 100) AS "p95Us",
          (SELECT COUNT(*) FROM ranked WHERE ranked.operation_id = tallies.operation_id) AS timed
        FROM tallies ORDER BY calls DESC, operation_id ASC`,
    })
    const durations = SqlSchema.findAll({
      Request: Schema.Struct({ sinceHour: Schema.NullOr(Schema.Number), untilHour: Schema.NullOr(Schema.Number), operations: Schema.Array(Schema.String) }),
      Result: BucketRow,
      execute: query => sql`SELECT operation_id AS "operationId", CAST(part.key AS INTEGER) AS bucket, SUM(part.value) AS calls
        FROM trace_durations, json_each(trace_durations.buckets) part
        WHERE operation_id IN ${sql.in(query.operations)} AND (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
          AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
        GROUP BY operation_id, bucket`,
    })
    const seen = SqlSchema.findAll({
      Request: Schema.Struct({ sinceHour: Schema.NullOr(Schema.Number), untilHour: Schema.NullOr(Schema.Number) }),
      Result: SeenRow,
      execute: window => sql`SELECT DISTINCT operation_id AS "operationId" FROM trace_hourly
        WHERE (${window.sinceHour} IS NULL OR hour >= ${window.sinceHour}) AND (${window.untilHour} IS NULL OR hour < ${window.untilHour})`,
    })
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      const sinceHour = hourOf(input.since)
      const untilHour = untilHourOf(input.until)
      const declaredOperations = yield* kernel.operations
      const openEnded = new Set(
        declaredOperations
          .filter(operation => operation.kind === 'stream' || operation.kind === 'subscription' || operation.openEnded === true)
          .map(operation => operation.id),
      )
      const [rows, called, countedSince] = yield* Effect.all([
        totals({
          openEnded: [...openEnded],
          sinceHour,
          untilHour,
          sinceUs: input.since === undefined ? null : input.since * 1_000,
          untilUs: input.until === undefined ? null : input.until * 1_000,
          rows: maxOperations,
        }).pipe(Effect.mapError(storeError)),
        seen({ sinceHour, untilHour }).pipe(Effect.mapError(storeError)),
        countedSinceOf(sql),
      ])
      const bucketRows =
        rows.length === 0 ? [] : yield* durations({ sinceHour, untilHour, operations: rows.map(row => row.operationId) }).pipe(Effect.mapError(storeError))
      const bucketsOf = Map.groupBy(bucketRows, row => row.operationId)
      const ranksOf = (row: typeof TotalsRow.Type) => {
        const summarized = bucketRanks((bucketsOf.get(row.operationId) ?? []).map((bucket): readonly [number, number] => [bucket.bucket, bucket.calls]))
        return summarized.timed > row.timed ? summarized : row
      }
      const named = yield* Effect.forEach(rows, row =>
        Effect.map(pluginFor(kernel, invocation, row.operationId), plugin => ({
          operationId: row.operationId,
          plugin,
          calls: row.calls,
          failures: row.failures,
          failureRate: row.calls === 0 ? 0 : row.failures / row.calls,
          callers: row.callers,
          p50Ms: toMs(ranksOf(row).p50Us),
          p95Ms: toMs(ranksOf(row).p95Us),
          bytesOut: row.bytesOut,
          p50Bytes: row.p50Bytes,
          p95Bytes: row.p95Bytes,
          openEnded: openEnded.has(row.operationId),
        })),
      )
      const reached = new Set(called.map(row => row.operationId))
      const declared = declaredOperations.filter(operation => !reached.has(operation.id))
      const idle = yield* Effect.forEach(declared, operation =>
        Effect.map(pluginFor(kernel, invocation, operation.id), plugin => ({ operationId: operation.id, plugin })),
      )
      const inPlugin = <Row extends { readonly plugin: string | null }>(list: ReadonlyArray<Row>) =>
        input.plugin === undefined ? list : list.filter(row => row.plugin === input.plugin)

      return {
        operations: inPlugin(named).slice(0, input.limit ?? 20),
        idle: [...inPlugin(idle)].sort((left, right) => left.operationId.localeCompare(right.operationId)),
        countedSince,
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
    "Which skills were loaded, from every runtime NOTREcode runs (a Skill tool call, a read of a SKILL.md, skills.get, or a person's /skill), most loaded first: loads, how many by an agent rather than a person, failures and the last load, plus since when loads are counted. Never reads a payload. Needs the tracing plugin with its store.",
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
      execute: query => sql`SELECT subject AS skill, SUM(calls) AS loads,
          SUM(CASE WHEN caller = 'human' THEN 0 ELSE calls END) AS "byAgents", SUM(failures) AS failures, MAX(last_us) AS "lastUs"
        FROM trace_hourly
        WHERE operation_id = ${skillLoadOperation} AND subject != '' AND (${query.sinceHour} IS NULL OR hour >= ${query.sinceHour})
          AND (${query.untilHour} IS NULL OR hour < ${query.untilHour})
        GROUP BY subject ORDER BY loads DESC, skill ASC LIMIT ${query.limit}`,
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
