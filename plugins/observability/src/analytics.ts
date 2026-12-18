import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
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
  p50Ms: Schema.Number,
  p95Ms: Schema.Number,
  /** JSON bytes its answers sent in the window, nearest rank per call; `null` when no call in it was measured. */
  bytesOut: Schema.NullOr(Count),
  p50Bytes: Schema.NullOr(Count),
  p95Bytes: Schema.NullOr(Count),
})

const AnalyticsQuery = Schema.Struct({
  /** Epoch milliseconds, inclusive: only calls that started since. */
  since: Schema.optionalKey(Count),
  /** Only the operations the plugin serves in the current generation. */
  plugin: Schema.optionalKey(Schema.String),
  /** How many of the totalled operations to answer. Default 20. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
})
type AnalyticsQuery = typeof AnalyticsQuery.Type

export const analyticsOperations = defineOperation({
  id: 'analytics.operations',
  kind: 'query',
  exposure: ['default'],
  description:
    'Latency, failure rate and answer size per operation for the calls the local trace store kept, busiest first: calls, failures, failure rate, p50 and p95 duration, JSON bytes out (total, p50, p95), and the plugin that serves each one today. Bounded to the 200 busiest operations and never reads a payload. Needs the tracing plugin with its store.',
  input: AnalyticsQuery,
  output: Schema.Struct({ operations: Schema.Array(OperationStats) }),
  error: TraceStoreError,
})

/** The busiest operations one query totals, before `plugin` narrows and `limit` cuts: bounded, never the whole store. */
const maxOperations = 200

/** A span's seconds the way a person reads them: microseconds to milliseconds, to the microsecond. */
const toMs = (micros: number) => Math.round(micros) / 1_000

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

const TotalsRequest = Schema.Struct({ sinceUs: Schema.NullOr(Schema.Number), rows: Schema.Int })

const TotalsRow = Schema.Struct({
  operationId: Schema.String,
  calls: Schema.Number,
  failures: Schema.Number,
  p50Us: Schema.Number,
  p95Us: Schema.Number,
  bytesOut: Schema.NullOr(Schema.Number),
  p50Bytes: Schema.NullOr(Schema.Number),
  p95Bytes: Schema.NullOr(Schema.Number),
})

/**
 * `analytics.operations`: the trace store read as statistics. One query totals every operation in the window (nearest
 * rank for the percentiles, so the numbers are the calls' own durations and never an interpolation), then the live
 * generation names the plugin behind each one. `sql` is the store's own client, captured by the plugin's setup.
 */
export const operationAnalytics =
  (sql: SqlClient.SqlClient) =>
  (input: AnalyticsQuery): Effect.Effect<{ readonly operations: ReadonlyArray<typeof OperationStats.Type> }, TraceStoreError, Kernel> => {
    const totals = SqlSchema.findAll({
      Request: TotalsRequest,
      Result: TotalsRow,
      execute: query => sql`WITH spans AS (
          SELECT operation_id, status, MAX(0, end_us - start_us) AS duration_us,
            CAST(json_extract(attributes, '$."output.bytes"') AS INTEGER) AS bytes
          FROM trace_spans
          WHERE operation_id IS NOT NULL AND (${query.sinceUs} IS NULL OR start_us >= ${query.sinceUs})
        ),
        tallies AS (
          SELECT operation_id, COUNT(*) AS calls, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS failures, SUM(bytes) AS bytes_out
          FROM spans GROUP BY operation_id
        ),
        ranked AS (
          SELECT operation_id, duration_us,
            ROW_NUMBER() OVER (PARTITION BY operation_id ORDER BY duration_us) AS position,
            COUNT(*) OVER (PARTITION BY operation_id) AS total
          FROM spans
        ),
        sized AS (
          SELECT operation_id, bytes,
            ROW_NUMBER() OVER (PARTITION BY operation_id ORDER BY bytes) AS position,
            COUNT(*) OVER (PARTITION BY operation_id) AS total
          FROM spans WHERE bytes IS NOT NULL
        )
        SELECT tallies.operation_id AS "operationId", tallies.calls, tallies.failures, tallies.bytes_out AS "bytesOut",
          (SELECT bytes FROM sized WHERE sized.operation_id = tallies.operation_id AND sized.position = (sized.total + 1) / 2) AS "p50Bytes",
          (SELECT bytes FROM sized WHERE sized.operation_id = tallies.operation_id AND sized.position = (95 * sized.total + 99) / 100) AS "p95Bytes",
          (SELECT duration_us FROM ranked WHERE ranked.operation_id = tallies.operation_id AND ranked.position = (ranked.total + 1) / 2) AS "p50Us",
          (SELECT duration_us FROM ranked WHERE ranked.operation_id = tallies.operation_id AND ranked.position = (95 * ranked.total + 99) / 100) AS "p95Us"
        FROM tallies ORDER BY calls DESC, operation_id ASC LIMIT ${query.rows}`,
    })
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      const rows = yield* totals({ sinceUs: input.since === undefined ? null : input.since * 1_000, rows: maxOperations }).pipe(
        Effect.mapError(error => new TraceStoreError({ reason: `trace store query failed: ${error.message}` })),
      )
      const named = yield* Effect.forEach(rows, row =>
        Effect.map(pluginFor(kernel, invocation, row.operationId), plugin => ({
          operationId: row.operationId,
          plugin,
          calls: row.calls,
          failures: row.failures,
          failureRate: row.calls === 0 ? 0 : row.failures / row.calls,
          p50Ms: toMs(row.p50Us),
          p95Ms: toMs(row.p95Us),
          bytesOut: row.bytesOut,
          p50Bytes: row.p50Bytes,
          p95Bytes: row.p95Bytes,
        })),
      )

      const narrowed = input.plugin === undefined ? named : named.filter(row => row.plugin === input.plugin)
      return { operations: narrowed.slice(0, input.limit ?? 20) }
    })
  }

/**
 * One skill's row: how often it was loaded in the window, how many of those loads an agent made rather than a person,
 * how many failed, and when it was last loaded. Counting loads means counting `skills.get` calls, so nothing but the
 * skill's name is read: a span carries identities and counts, never instructions or a path.
 */
const SkillStats = Schema.Struct({
  skill: Schema.String,
  loads: Count,
  /** Loads whose caller was not a person: `skills.get` from an agent turn, a tool or a peer. */
  byAgents: Count,
  failures: Count,
  /** Epoch milliseconds of the last load. */
  lastLoadedAt: Count,
})

const SkillsQuery = Schema.Struct({
  /** Epoch milliseconds, inclusive: only loads that started since. */
  since: Schema.optionalKey(Count),
  /** How many of the totalled skills to answer. Default 20. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
})
type SkillsQuery = typeof SkillsQuery.Type

export const analyticsSkills = defineOperation({
  id: 'analytics.skills',
  kind: 'query',
  description:
    'Which skills were loaded (skills.get) in the calls the local trace store kept, most loaded first: loads, how many by an agent rather than a person, failures and the last load. Never reads a payload. Needs the tracing plugin with its store.',
  input: SkillsQuery,
  output: Schema.Struct({ skills: Schema.Array(SkillStats) }),
  error: TraceStoreError,
})

const SkillRequest = Schema.Struct({ sinceUs: Schema.NullOr(Schema.Number), limit: Schema.Int })

const SkillRow = Schema.Struct({
  skill: Schema.String,
  loads: Schema.Number,
  byAgents: Schema.Number,
  failures: Schema.Number,
  lastUs: Schema.Number,
})

/**
 * `analytics.skills`: the trace store read for the one identity a skill load names. `skills.get` puts the skill's name
 * on its span (never its instructions), so one grouped query answers per skill; a load a person made is not counted as
 * one by an agent. `sql` is the store's own client, captured by the plugin's setup.
 */
export const skillAnalytics =
  (sql: SqlClient.SqlClient) =>
  (input: SkillsQuery): Effect.Effect<{ readonly skills: ReadonlyArray<typeof SkillStats.Type> }, TraceStoreError> => {
    const totals = SqlSchema.findAll({
      Request: SkillRequest,
      Result: SkillRow,
      execute: query => sql`SELECT json_extract(attributes, '$."skill.name"') AS skill, COUNT(*) AS loads,
          SUM(CASE WHEN json_extract(attributes, '$."participant.kind"') = 'human' THEN 0 ELSE 1 END) AS "byAgents",
          SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS failures, MAX(start_us) AS "lastUs"
        FROM trace_spans
        WHERE operation_id = 'skills.get' AND json_extract(attributes, '$."skill.name"') IS NOT NULL
          AND (${query.sinceUs} IS NULL OR start_us >= ${query.sinceUs})
        GROUP BY skill ORDER BY loads DESC, skill ASC LIMIT ${query.limit}`,
    })
    return totals({ sinceUs: input.since === undefined ? null : input.since * 1_000, limit: input.limit ?? 20 }).pipe(
      Effect.mapError(error => new TraceStoreError({ reason: `trace store query failed: ${error.message}` })),
      Effect.map(rows => ({
        skills: rows.map(row => ({
          skill: row.skill,
          loads: row.loads,
          byAgents: row.byAgents,
          failures: row.failures,
          lastLoadedAt: Math.floor(row.lastUs / 1_000),
        })),
      })),
    )
  }
