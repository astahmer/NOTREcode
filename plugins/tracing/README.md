# @notrecode/tracing

One span per operation call, kept in a local SQLite trace store and optionally exported to an OpenTelemetry collector over
OTLP/HTTP, as the `tracing` built-in entry. Off by default: a span costs about 5x a direct call (see the observability
bench); when tracing is on it installs its own exporting tracer around each call, so no entry point wiring is needed.

## What it provides

| Export                                                                                  | Kind                                     | What                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracingPlugin`                                                                         | plugin                                   | One `op <id>` span per operation (`contributeEach` `around`, band `outermost`): `participant.id/kind`, `correlation.id`, `scope.thread/project`, `plan.identity` on pinned calls. Streams get one span. |
| `makeTracingPlugin({ store?, otlp?, includeDatabase? })` (`@notrecode/tracing/tracing`) | plugin (needs `SqlClient` for the store) | Installs its own exporting tracer around each call: spans go to the local SQLite trace store (`traces.list`, `traces.get`, `runs.inspect`) and/or an OTLP/HTTP collector.                               |
| `makeOtlpExporter`, `makeTraceStore`                                                    | `SpanExporter`s                          | The OTLP/HTTP JSON batcher and the SQLite store behind the plugin, usable on their own with `tracerLayer`.                                                                                              |
| `exportingTracer`, `tracerLayer`, `SpanExporter`, `FinishedSpan`                        | exporter seam                            | Effect's native tracer plus a synchronous hand-off of each ended span to an exporter.                                                                                                                   |
| `traces.list`, `traces.get`, `runs.inspect`, `analytics.operations`, `analytics.skills` | operation contracts                      | The stored spans, the run inspector and the operation tables.                                                                                                                                           |

## Operations

1. `traces.list` `{ runId?, thread?, operation?, correlationId?, errors?, since?, limit? }` → `{ traces: [{ traceId, name, operationId, startedAt, durationMs, spans, errors, correlationId, thread, runId, planIdentity }] }`, newest first.
2. `traces.get` `{ traceId }` → the summary plus `tree`: spans depth first with `depth`, `indent`, `offsetMs`, `durationMs`, `status` and bounded identity attributes.
3. `runs.inspect` `{ runId }` → `{ run, duration, timeline, traces, decisions, usage, missing }`: `runs.get` + `runs.timeline` + every stored trace with a span carrying `run.id` + the verdicts recorded under those traces' correlation ids + `usage.report` by model in the run's thread over its lifetime.
4. `analytics.operations` and `analytics.skills`: per-operation and per-skill totals over the stored hourly summaries, bounded to the busiest rows, never a payload.

## Design

1. **Tracing is a plugin.** Without `tracingPlugin`, `kernel.explain(op).direct` stays `true`; an operation nobody extends compiles to its implementation.
2. **Spans carry identities, not payloads**: operation id, participant, correlation, scope, `plan.identity` of the pin that served a durable run.
3. **The SQL store migrates itself** and keeps `maxSpans`, `maxAgeHours` and `maxQueue` bounds; failed writes and dropped spans report to `@notrecode/health`.
4. **OTLP: adopt the encoding, own the batcher.** Effect 4.1's OTLP/HTTP JSON wire format, with a bounded batcher (`maxQueue` dropping queue, one request in flight, bounded retries) that reports failed batches and dropped spans to `health.report` and flushes on unload. Header values are `secret:ALIAS` references resolved server-side when the plugin loads.
5. **`effect/sql` spans are dropped by default** (`includeDatabase: false`).
6. **The run inspector joins by identity, not payload**: traces by `run.id`, verdicts by the traces' `correlation.id`, usage from the run thread over the run's lifetime.
7. **The `trace` activity kind exists only while the store is open**: with tracing off, `trace` is reported unavailable.

## Tests

`test/tracing.test.ts`, `test/trace-store.test.ts`, `test/otlp.test.ts`, `test/inspector.test.ts`, `test/analytics*.test.ts`,
`test/runs-panel-trace.test.ts` and the `ui-traces*` and `ui-inspection-line` tests cover the plugin, store, exporter,
inspector and their UI.
