import { contribute, type Contribution, type EachContribution } from '@notrecode/kernel/contribution'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { tracesActivity } from './activity.ts'
import { analyticsOperations, analyticsSkills, operationAnalytics, skillAnalytics } from './analytics.ts'
import { healthReport, reportHealth } from '@notrecode/runtime-contracts/health'
import { inspectRun } from './inspector.ts'
import { makeOtlpExporter, type OtlpExporterOptions, type OtlpOutcome } from './otlp.ts'
import { makeTraceStore, type TraceStoreOptions, type TraceStoreOutcome } from './trace-store.ts'
import { exportingTracer, type FinishedSpan, type SpanExporter } from './tracer-exporter.ts'
import { runsInspect, tracesGet, tracesList } from './traces-contracts.ts'
import { spanContribution } from './tracing.ts'
import { tracesPanel, tracesSettingsLink } from './ui-metadata.ts'

export interface TracingOptions {
  /** Keep spans in the local SQLite trace store and serve `traces.list`, `traces.get` and `runs.inspect`. Needs `SqlClient`. */
  readonly store?: TraceStoreOptions
  /** Post spans to an OpenTelemetry collector over OTLP/HTTP. Off unless set. */
  readonly otlp?: OtlpExporterOptions
  /** HTTP for the OTLP exporter. Default the platform `fetch`. */
  readonly http?: OtlpExporterOptions['http']
  /** Also keep `effect/sql` query and transaction spans (dozens per run). Default false: operation and work spans only. */
  readonly includeDatabase?: boolean
}

/** A failure the exporters see outside any call reaches `health.report` once the kernel is live. */
const healthFrom = (handle: typeof KernelHandle.Service) => (input: Parameters<typeof reportHealth>[0]) =>
  Effect.flatMap(handle.ready, kernel => Effect.provideService(reportHealth(input), Kernel, kernel))

const otlpHealth = (report: ReturnType<typeof healthFrom>, endpoint: string) => (outcome: OtlpOutcome) => {
  const problem = `spans could not be posted to the OpenTelemetry collector at ${endpoint}`
  const hint =
    'Check that the collector is up and plugins.builtin.tracing.config.otlp (endpoint, headers) is right; local traces are still in `notre traces list`.'
  if (outcome._tag === 'Failed') return report({ source: 'tracing.otlp', problem, hint, error: `${outcome.spans} span(s) dropped: ${outcome.error}` })
  if (outcome._tag === 'Dropped')
    return report({
      source: 'tracing.otlp',
      problem: 'spans were dropped because the OTLP export queue was full',
      hint: 'Raise plugins.builtin.tracing.config.otlp.maxQueue, lower exportIntervalMillis, or check the collector.',
      error: `${outcome.spans} span(s) dropped`,
    })
  return outcome.afterFailure ? report({ source: 'tracing.otlp', problem, hint, status: 'recovered' }) : Effect.void
}

const storeHealth = (report: ReturnType<typeof healthFrom>) => (outcome: TraceStoreOutcome) => {
  const problem = 'spans could not be written to the local trace store'
  const hint = 'Check that the SQLite database under NOTRECODE_HOME is writable, or set plugins.builtin.tracing.config.store.enabled to false.'
  if (outcome._tag === 'Failed') return report({ source: 'tracing.store', problem, hint, error: outcome.error })
  if (outcome._tag === 'Dropped')
    return report({
      source: 'tracing.store',
      problem: 'spans were dropped because the trace store queue was full',
      hint: 'Raise plugins.builtin.tracing.config.store.maxQueue, or trace fewer operations.',
      error: `${outcome.spans} span(s) dropped`,
    })
  return outcome.afterFailure ? report({ source: 'tracing.store', problem, hint, status: 'recovered' }) : Effect.void
}

/** `effect/sql` statement and transaction spans: one per query, so a single run start writes dozens of them. */
const isDatabaseSpan = (span: FinishedSpan) =>
  span.attributes.has('db.query.text') || span.attributes.has('db.operation.name') || span.attributes.has('db.system.name') || span.name === 'sql.transaction'

/** The reads this plugin serves, and the failure reports its own exporters raise: never traced into the store. */
const storeReads: ReadonlyArray<string> = [tracesList.id, tracesGet.id, analyticsOperations.id, analyticsSkills.id, healthReport.id]

const fanOut = (exporters: ReadonlyArray<SpanExporter>, includeDatabase: boolean): SpanExporter => ({
  export: span => {
    if (!includeDatabase && isDatabaseSpan(span)) return
    for (const exporter of exporters) exporter.export(span)
  },
})

/**
 * Tracing is a plugin, not a kernel feature: one cross-cutting `around` contribution wraps every operation in an
 * `op <id>` span with who called it, in which scope and on which pinned plan. Without this plugin, operations compile
 * to their implementation and pay nothing.
 *
 * `tracingPlugin` sends spans to whatever `Tracer` the caller provides (see `exportingTracer`). `makeTracingPlugin`
 * installs its own exporting tracer around each call, so no entry point wiring is needed: spans land in the
 * local SQLite store (`traces.list`, `traces.get`, `runs.inspect`) and/or an OTLP collector.
 */
export const makeTracingPlugin = (options: TracingOptions = {}) => {
  const store = options.store
  return definePlugin({
    id: 'tracing',
    version: '1.1.0',
    operations: store === undefined ? [] : [tracesList, tracesGet, runsInspect, analyticsOperations, analyticsSkills],
    setup: Effect.gen(function* () {
      const report = healthFrom(yield* KernelHandle)
      const exporters: Array<SpanExporter> = []
      const contributions: Array<Contribution | EachContribution> = []
      if (store !== undefined) {
        const traces = yield* makeTraceStore({ ...store, onOutcome: storeHealth(report) })
        exporters.push(traces.exporter)
        contributions.push(
          contribute(tracesList).impl({ name: 'store', run: input => Effect.map(traces.list(input), found => ({ traces: found })) }),
          contribute(tracesGet).impl({ name: 'store', run: input => traces.get(input.traceId) }),
          contribute(runsInspect).impl({ name: 'store', run: input => inspectRun({ runId: input.runId, list: traces.list, get: traces.get }) }),
          contribute(analyticsOperations).impl({ name: 'store', run: operationAnalytics(yield* SqlClient.SqlClient) }),
          contribute(analyticsSkills).impl({ name: 'store', run: skillAnalytics(yield* SqlClient.SqlClient) }),
          // The activity kind exists only while the store does: with tracing off, `trace` is reported unavailable.
          ...tracesActivity,
        )
      }
      if (options.otlp !== undefined) {
        const otlp = options.otlp
        const settings = { ...otlp, onOutcome: otlpHealth(report, otlp.endpoint) }
        exporters.push(yield* makeOtlpExporter(options.http === undefined ? settings : { ...settings, http: options.http }))
      }

      return [
        spanContribution(exportingTracer(fanOut(exporters, options.includeDatabase === true)), storeReads),
        ...contributions,
        contributeUi({ plugin: 'tracing', entries: [tracesPanel, tracesSettingsLink] }),
      ]
    }),
  })
}
