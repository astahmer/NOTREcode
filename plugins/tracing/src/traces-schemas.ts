import { Schema } from 'effect'
import { UsageGroup } from '@notrecode/runtime-contracts/usage'
import { DecisionEntry } from '@notrecode/decisions/contracts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** One trace: its root span and what it holds. */
export const TraceSummary = Schema.Struct({
  traceId: Schema.String,
  /** The root span's name (`op runs.start`), or the earliest span's when the root was not stored. */
  name: Schema.String,
  operationId: Schema.NullOr(Schema.String),
  startedAt: Count,
  durationMs: Schema.Number,
  spans: Count,
  errors: Count,
  correlationId: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  planIdentity: Schema.NullOr(Schema.String),
})
export type TraceSummary = typeof TraceSummary.Type

/** One span in depth-first order, with what a tree view needs (`depth`, `offsetMs` from the trace start). */
export const TraceSpan = Schema.Struct({
  spanId: Schema.String,
  parentSpanId: Schema.NullOr(Schema.String),
  name: Schema.String,
  status: Schema.Literals(['ok', 'error']),
  startedAt: Count,
  offsetMs: Schema.Number,
  durationMs: Schema.Number,
  depth: Count,
  /** Two spaces per depth level, so a terminal renders the tree without code. */
  indent: Schema.String,
  /** Identities and counts only (the tracing plugin never records payloads), values cut at 256 characters. */
  attributes: Schema.Record(Schema.String, Schema.String),
})
export type TraceSpan = typeof TraceSpan.Type

export const TraceDetail = Schema.Struct({ ...TraceSummary.fields, tree: Schema.Array(TraceSpan) })
export type TraceDetail = typeof TraceDetail.Type

/** One `runs.timeline` entry, as the runs plugin returns it (decoded loosely: the runs plugin is an optional peer). */
export const InspectorEvent = Schema.Struct({
  /** `state`, `activity`, `approval`, `wait`, `signal`, `compensation` or `child`. */
  kind: Schema.String,
  name: Schema.String,
  status: Schema.String,
  startedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
  /** Since the run was created, preformatted (`+1.2s`). */
  offset: Schema.String,
  duration: Schema.NullOr(Schema.String),
  attempts: Schema.Number,
  detail: Schema.NullOr(Schema.String),
  /** The run this entry started or waits on (`runs.timeline` names it only for kind `child`). */
  childRunId: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type InspectorEvent = typeof InspectorEvent.Type

export const RunInspection = Schema.Struct({
  run: Schema.Struct({
    runId: Schema.String,
    kind: Schema.String,
    state: Schema.String,
    reason: Schema.NullOr(Schema.String),
    threadId: Schema.NullOr(Schema.String),
    createdAt: Count,
    updatedAt: Count,
    planIdentity: Schema.NullOr(Schema.String),
  }),
  /** Wall time from creation to settling (or now), preformatted; `null` without `runs.timeline`. */
  duration: Schema.NullOr(Schema.String),
  /** The run journal, oldest first (`runs.timeline`). */
  timeline: Schema.Array(InspectorEvent),
  /** Every stored trace that touched the run, oldest first, as span trees. */
  traces: Schema.Array(TraceDetail),
  /** Guard verdicts recorded under the correlation ids of those traces. */
  decisions: Schema.Array(DecisionEntry),
  /** Usage in the run's thread while it ran, by model; `null` when the run has no thread. */
  usage: Schema.NullOr(Schema.Array(UsageGroup)),
  /** The model the run answered on and why, from `threads.model`; null without a thread or without a recorded answer. */
  model: Schema.NullOr(
    Schema.Struct({
      model: Schema.String,
      effort: Schema.NullOr(Schema.String),
      /** Preformatted: the first answer, a pick, an effort change, a failover with its reason. */
      why: Schema.String,
    }),
  ),
  /** Every model change this run caused, oldest first (a failover and its way back included). */
  modelChanges: Schema.Array(
    Schema.Struct({
      from: Schema.NullOr(Schema.String),
      to: Schema.String,
      reason: Schema.String,
      detail: Schema.NullOr(Schema.String),
      by: Schema.NullOr(Schema.String),
      at: Count,
    }),
  ),
  /** What could not be joined and why (a plugin not loaded, a store that failed). */
  missing: Schema.Array(Schema.String),
})
export type RunInspection = typeof RunInspection.Type
