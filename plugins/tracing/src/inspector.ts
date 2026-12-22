import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Schema } from 'effect'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { decisionsRecent } from '@notrecode/decisions/contracts'
import type { TraceListQuery } from './trace-store.ts'
import { InspectorEvent, type RunInspection, type TraceDetail, type TraceNotFound, type TraceStoreError, type TraceSummary } from './traces-contracts.ts'

/** The fields of `runs.get` the inspector shows; decoded loosely so the runs plugin stays an optional peer. */
const RunFields = Schema.Struct({
  runId: Schema.String,
  kind: Schema.String,
  state: Schema.String,
  reason: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  pin: Schema.optionalKey(Schema.Struct({ identity: Schema.String })),
})

const Timeline = Schema.Struct({ duration: Schema.String, entries: Schema.Array(InspectorEvent) })

/**
 * `threads.model` as the threads plugin answers it, decoded structurally: observability never imports threads, so a
 * peer that answers more fields than this still decodes.
 */
const ThreadModelAnswer = Schema.Struct({
  changes: Schema.Array(
    Schema.Struct({
      from: Schema.NullOr(Schema.Struct({ model: Schema.String, effort: Schema.NullOr(Schema.String) })),
      to: Schema.Struct({ model: Schema.String, effort: Schema.NullOr(Schema.String) }),
      reason: Schema.String,
      detail: Schema.NullOr(Schema.String),
      by: Schema.NullOr(Schema.String),
      /** The run whose model call answered on `to`; null for a change no run caused. */
      runId: Schema.NullOr(Schema.String),
      at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
})
type ThreadChange = (typeof ThreadModelAnswer.Type)['changes'][number]

const decodeRun = Schema.decodeUnknownEffect(RunFields)
const decodeTimeline = Schema.decodeUnknownEffect(Timeline)
const decodeThreadModel = Schema.decodeUnknownEffect(ThreadModelAnswer)

/**
 * Why the thread runs on this model, in words a person reads next to the cost. `own` is false for a change an earlier
 * run caused, which the answer says rather than passing another run's choice off as this one's.
 */
export const whyOf = (change: { readonly reason: string; readonly detail: string | null; readonly by: string | null }, own: boolean): string => {
  let why: string
  switch (change.reason) {
    case 'initial':
      why = "the thread's first answer"
      break
    case 'selected':
      why = `picked by ${change.by ?? 'a setting'}`
      break
    case 'effort':
      why = 'reasoning effort changed'
      break
    case 'failover':
      why = `failover from the requested model: ${change.detail ?? 'no reason recorded'}`
      break
    case 'restored':
      why = 'back on the requested model after a failover'
      break
    default:
      why = change.reason
  }
  return own ? why : `${why} (earlier in the thread)`
}

const why = (what: string) => (error: { readonly message: string }) => Effect.succeed({ ok: false as const, missing: `${what}: ${error.message}` })

/**
 * A peer the kernel cannot resolve is not in this boot, so name the plugin to turn on rather than the kernel's error
 * class; a peer that failed for a real reason keeps its own message.
 */
const unavailable = (input: {
  readonly operation: string
  readonly plugin: string
  readonly error: { readonly _tag: string; readonly message: string }
}): string =>
  input.error._tag === 'ResolutionError' ? `${input.plugin} is off: notre plugins enable ${input.plugin}` : `${input.operation}: ${input.error.message}`

/**
 * `runs.inspect`: one run joined across the plugins that know about it, each read through the kernel, so a missing
 * peer (runs, decisions, usage) shows up in `missing` instead of failing the whole view.
 */
export const inspectRun = Effect.fn('inspect run')(function* (options: {
  readonly runId: string
  readonly list: (query: TraceListQuery) => Effect.Effect<ReadonlyArray<TraceSummary>, TraceStoreError>
  readonly get: (traceId: string) => Effect.Effect<TraceDetail, TraceStoreError | TraceNotFound>
}): Effect.fn.Return<RunInspection, TraceStoreError, Kernel> {
  const kernel = yield* Kernel
  const missing: Array<string> = []
  const run = yield* kernel.invokeEncoded('runs.get', { runId: options.runId }).pipe(
    Effect.flatMap(decodeRun),
    Effect.map(value => ({ ok: true as const, value })),
    Effect.catch(why('runs.get')),
  )
  if (!run.ok) missing.push(run.missing)
  const timeline = yield* kernel.invokeEncoded('runs.timeline', { runId: options.runId }).pipe(
    Effect.flatMap(decodeTimeline),
    Effect.catch(error =>
      Effect.as(
        Effect.sync(() => missing.push(unavailable({ operation: 'runs.timeline', plugin: 'runs', error }))),
        undefined,
      ),
    ),
  )
  const summaries = yield* options.list({ runId: options.runId, limit: 50 })
  const traces = yield* Effect.forEach(summaries.toReversed(), summary =>
    options.get(summary.traceId).pipe(Effect.catchTag('TraceNotFound', () => Effect.succeed(undefined))),
  ).pipe(Effect.map(found => found.filter(trace => trace !== undefined)))
  const correlations = new Set(traces.flatMap(trace => trace.tree.flatMap(span => span.attributes['correlation.id'] ?? [])))
  const decisions = yield* kernel.invoke(decisionsRecent, { limit: 256 }).pipe(
    Effect.map(result => result.entries.filter(entry => correlations.has(entry.correlationId))),
    Effect.catch(error =>
      Effect.as(
        Effect.sync(() => missing.push(unavailable({ operation: 'decisions.recent', plugin: 'decisions', error }))),
        [],
      ),
    ),
  )
  const thread = run.ok ? run.value.threadId : null
  const usage =
    !run.ok || thread === null
      ? null
      : yield* kernel.invoke(usageReport, { groupBy: 'model', thread, from: run.value.createdAt, to: run.value.updatedAt + 1 }).pipe(
          Effect.map(report => report.groups),
          Effect.catch(error =>
            Effect.as(
              Effect.sync(() => missing.push(unavailable({ operation: 'usage.report', plugin: 'usage', error }))),
              null,
            ),
          ),
        )
  const changes: ReadonlyArray<ThreadChange> =
    !run.ok || thread === null
      ? []
      : yield* kernel.invokeEncoded('threads.model', { thread }).pipe(
          Effect.flatMap(decodeThreadModel),
          Effect.map(answer => answer.changes),
          Effect.catch(error =>
            Effect.as(
              Effect.sync(() => missing.push(unavailable({ operation: 'threads.model', plugin: 'threads', error }))),
              [],
            ),
          ),
        )

  // The change whose model call answered for this run, else the thread's model as it stood when the run settled.
  const own = changes.filter(change => change.runId === options.runId)
  const picked = own.at(-1) ?? (run.ok ? changes.filter(change => change.at <= run.value.updatedAt).at(-1) : undefined)
  return {
    run: run.ok
      ? {
          runId: run.value.runId,
          kind: run.value.kind,
          state: run.value.state,
          reason: run.value.reason,
          threadId: run.value.threadId,
          createdAt: Math.max(0, Math.round(run.value.createdAt)),
          updatedAt: Math.max(0, Math.round(run.value.updatedAt)),
          planIdentity: run.value.pin?.identity ?? null,
        }
      : { runId: options.runId, kind: 'unknown', state: 'unknown', reason: null, threadId: null, createdAt: 0, updatedAt: 0, planIdentity: null },
    duration: timeline?.duration ?? null,
    timeline: timeline?.entries ?? [],
    traces,
    decisions,
    usage,
    model: picked === undefined ? null : { model: picked.to.model, effort: picked.to.effort, why: whyOf(picked, own.length > 0) },
    modelChanges: own.map(change => ({
      from: change.from?.model ?? null,
      to: change.to.model,
      reason: change.reason,
      detail: change.detail,
      by: change.by,
      at: change.at,
    })),
    missing,
  }
})
