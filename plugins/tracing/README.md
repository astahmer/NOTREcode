# @notrecode/tracing

One span per operation call, kept in a local SQLite trace store and optionally exported to an OpenTelemetry collector over
OTLP/HTTP, as the `tracing` built-in entry. Off by default: a span costs about 5x a direct call (see the observability
bench); when tracing is on it installs its own exporting tracer around each call, so no entry point wiring is needed.

## What it provides

| Export                                                                                  | Kind                                     | What                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracingPlugin`                                                                         | plugin                                   | One `op <id>` span per operation (`contributeEach` `around`, band `outermost`): `participant.id/kind`, `channel`, `correlation.id`, `scope.thread/project`, `plan.identity` on pinned calls. Streams get one span. |
| `makeTracingPlugin({ store?, otlp?, includeDatabase? })` (`@notrecode/tracing/tracing`) | plugin (needs `SqlClient` for the store) | Installs its own exporting tracer around each call: spans go to the local SQLite trace store (`traces.list`, `traces.get`, `runs.inspect`) and/or an OTLP/HTTP collector.                                                               |
| `makeOtlpExporter`, `makeTraceStore`                                                    | `SpanExporter`s                          | The OTLP/HTTP JSON batcher and the SQLite store behind the plugin, usable on their own with `tracerLayer`.                                                                                                                              |
| `exportingTracer`, `tracerLayer`, `SpanExporter`, `FinishedSpan`                        | exporter seam                            | Effect's native tracer plus a synchronous hand-off of each ended span to an exporter.                                                                                                                                                   |
| `traces.list`, `traces.get`, `runs.inspect`, `analytics.operations`, `analytics.skills` | operation contracts                      | The stored spans, the run inspector and the operation tables.                                                                                                                                                                           |

## Operations

1. `traces.list` `{ runId?, thread?, operation?, correlationId?, errors?, since?, limit? }` → `{ traces: [{ traceId, name, operationId, startedAt, durationMs, spans, errors, correlationId, thread, runId, planIdentity, pid }] }`, newest first. `pid` is the process that recorded the root span, so two servers on one database can be told apart; it is `null` for a span an earlier build stored.
2. `traces.get` `{ traceId }` → the summary plus `tree`: spans depth first with `depth`, `indent`, `offsetMs`, `durationMs`, `status` and bounded identity attributes.
3. `runs.inspect` `{ runId }` → `{ run, duration, timeline, traces, decisions, usage, missing }`: `runs.get` + `runs.timeline` + every stored trace with a span carrying `run.id` + the verdicts recorded under those traces' correlation ids + `usage.report` by model in the run's thread over its lifetime.
4. `analytics.operations` `{ last?, since?, until?, sort?, operation?, plugin?, limit?, idle? }`: what this installation does most. One row per operation: calls, failures, failure rate, the errors behind it, callers by kind and by name (`topCallers`: the participant and the work it called from), calls per channel (`channels`; `background` is work the server does on its own), total, p50, p95 and slowest duration, answer size; plus the 5 slowest calls. `sort` ranks by `calls` (default), `failures`, `time` or `slowest`; `idle: true` lists the operations nobody called. Counts are kept 400 days, durations and channels 30, named callers 14 (`callersSince` says from when); ids inside a caller's name are replaced by `*`. Answer sizes come from the stored spans alone, so they describe about the last hour of a longer period.
5. `analytics.skills`: per-skill loads over the same hourly totals. Neither ever reads a payload.

## Design

1. **Tracing is a plugin.** Without `tracingPlugin`, `kernel.explain(op).direct` stays `true`; an operation nobody extends compiles to its implementation.
2. **Spans carry identities, not payloads**: operation id, participant, correlation, scope, `plan.identity` of the pin that served a durable run.
3. **The SQL store migrates itself** and keeps an hour of spans (`maxAgeHours`), at most 100,000 (`maxSpans`) and always the newest 5,000 (`minSpans`): whichever limit comes first, so a busy server keeps minutes, not an hour (about 5 at the 18,800 spans a minute the owner's two servers stored on 2026-12-24, about 19 at the 5,200 left without their bursts), and a server from before this limit on the same database cuts the table back to 5,000 until it restarts; `maxQueue` spans at most wait to be written; ended spans wait `writeIntervalMillis` (1 s) for a fuller batch, because a commit writes every page it touches (54 KB for a lone span, 2.5 KB each in a batch of 500), and every read writes what waits first; failed writes and dropped spans report to `@notrecode/health`.
4. **OTLP: adopt the encoding, own the batcher.** Effect 4.1's OTLP/HTTP JSON wire format, with a bounded batcher (`maxQueue` dropping queue, one request in flight, bounded retries) that reports failed batches and dropped spans to `health.report` and flushes on unload. Header values are `secret:ALIAS` references resolved server-side when the plugin loads.
5. **`effect/sql` spans are dropped by default** (`includeDatabase: false`).
6. **The run inspector joins by identity, not payload**: traces by `run.id`, verdicts by the traces' `correlation.id`, usage from the run thread over the run's lifetime.
7. **The `trace` activity kind exists only while the store is open**: with tracing off, `trace` is reported unavailable.

## Tests

`test/tracing.test.ts`, `test/trace-store.test.ts`, `test/otlp.test.ts`, `test/inspector.test.ts`, `test/analytics*.test.ts`,
`test/runs-panel-trace.test.ts` and the `ui-traces*` and `ui-inspection-line` tests cover the plugin, store, exporter,
inspector and their UI.
