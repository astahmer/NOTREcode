# @notrecode/observability

Tracing (a local trace store and an OTLP/HTTP exporter), a run inspector, usage attribution, guard-verdict history and health (background failures), all as plugins. Budgets moved to [`@notrecode/budgets`](../budgets/README.md). Replaces the retired `poc/observability` spike.

## What it provides

| Export                                                                                                          | Kind                                     | What                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracingPlugin`                                                                                                 | plugin                                   | One `op <id>` span per operation (`contributeEach` `around`, band `outermost`): `participant.id/kind`, `correlation.id`, `scope.thread/project`, `plan.identity` on pinned calls. Streams get one span.                                                                               |
| `usagePlugin`                                                                                                   | plugin (needs `UsageStore`)              | Implements `usage.record` and `usage.report`.                                                                                                                                                                                                                                         |
| `makeDecisionsPlugin()`                                                                                         | plugin (needs `DecisionRing`)            | Implements `decisions.recent`. An `Allow` that admitted an `Ask` carries `approvedBy` (the approver, or `envelope:<id>` for an approval envelope; persisted since migration `002`).                                                                                                   |
| `usageRecord` / `usageReport` / `decisionsRecent`                                                               | operation contracts                      | `usage.record` (mutation), `usage.report` (query), `decisions.recent` (query).                                                                                                                                                                                                        |
| `UsageStore`, `memoryUsageStore`, `sqlUsageStore`                                                               | service + layers                         | Swappable usage storage. The SQL layer needs any `effect/sql` `SqlClient` and migrates itself.                                                                                                                                                                                        |
| `DecisionRing`, `decisionRing({ capacity })`                                                                    | service + layer                          | Ring buffer of the last `capacity` (default 256) verdicts; the layer also provides the kernel's `DecisionLog`.                                                                                                                                                                        |
| `sqlDecisionRing({ capacity })`                                                                                 | layer (needs `SqlClient`)                | The same ring, also written to a `decisions` table (newest `capacity` rows) by a background writer, so `decisions.recent` answers across processes; closing the layer writes what is pending, and a read merges this process's not-yet-written verdicts. The runtime profiles use it. |
| `exportingTracer`, `tracerLayer`, `SpanExporter`, `FinishedSpan`                                                | exporter seam                            | Effect's native tracer plus a synchronous hand-off of each ended span to an exporter.                                                                                                                                                                                                 |
| `makeTracingPlugin({ store?, otlp?, includeDatabase? })` (`@notrecode/observability/tracing`)                   | plugin (needs `SqlClient` for the store) | Installs its own exporting tracer around each call: spans go to the local SQLite trace store (`traces.list`, `traces.get`, `runs.inspect`) and/or an OTLP/HTTP collector. Imported lazily by the runtime.                                                                             |
| `makeOtlpExporter`, `makeTraceStore`                                                                            | `SpanExporter`s                          | The OTLP/HTTP JSON batcher and the SQLite store behind the plugin, usable on their own with `tracerLayer`.                                                                                                                                                                            |
| `healthPlugin({ notifyAfter?, participant?, maxEntries? })`                                                     | plugin (needs `SqlClient`)               | `health.report`, `health.list`, `health.dismiss`; the `notifyAfter`-th failure of a streak sends one `notifications.send`.                                                                                                                                                            |
| `reportHealth` (`@notrecode/observability/health`)                                                              | helper                                   | What a plugin calls where it used to only log a swallowed failure; never fails.                                                                                                                                                                                                       |
| `makeDecisionsPlugin({ allowed? })`                                                                             | plugin (needs `DecisionRing`)            | `decisions.recent`, plus sampled `Allow` verdicts while `allowed: { sampleRate }` is set (config: `plugins.builtin.decisions.config.allowed.samplePercent`).                                                                                                                          |
| `UsageRecordInput`, `UsageEntry`, `UsageQuery`, `UsageGroup`, `UsageReport`, `DecisionEntry`, `UsageStoreError` | schemas                                  | Contract types for callers and other stores.                                                                                                                                                                                                                                          |

### Operations

1. `usage.record` `{ provider, model, participant?, thread?, account?, project?, inputTokens, outputTokens, cachedTokens, cacheWriteTokens?, costMicros, measured }` → the stored entry. `participant` defaults to the caller, `thread` to the caller's thread scope, `project` to the caller's project scope, `account`/`project` stay `null` when nobody recorded one, `at` comes from the Effect `Clock`. Counts are non-negative integers, checked at the boundary. The models plugin passes `Finish.account`, and the external runtimes pass the leased account and the thread's project.
2. `usage.report` `{ groupBy: 'participant' | 'thread' | 'model' | 'provider' | 'account' | 'project' | 'hour', from?, to?, participant?, thread?, model?, provider?, account?, project? }` → `{ groups: [{ key, calls, inputTokens, outputTokens, cachedTokens, cacheWriteTokens, costMicros, estimatedCalls }] }`, sorted by key (entries without a thread, account or project group under `null`, which the CLI and the web chart name per breakdown). `from` is inclusive, `to` exclusive, both epoch ms. `notre usage --by` takes the same seven (`hour` included, see below), `--account/--project/--provider/--model` narrow any of them, and Settings › Usage draws the four the owner asked for as bars.
3. `decisions.recent` `{ limit? }` → `{ entries: [{ sequence, at, operationId, contribution, verdict, correlationId }] }`, oldest first. A gap in `sequence` means entries were dropped.
4. `traces.list` `{ runId?, thread?, operation?, correlationId?, errors?, since?, limit? }` → `{ traces: [{ traceId, name, operationId, startedAt, durationMs, spans, errors, correlationId, thread, runId, planIdentity }] }`, newest first.
5. `traces.get` `{ traceId }` → the summary plus `tree`: spans depth first with `depth`, `indent`, `offsetMs`, `durationMs`, `status` and bounded identity attributes. `TraceNotFound` names the recovery (`notre traces list`, retention).
6. `runs.inspect` `{ runId }` → `{ run, duration, timeline, traces, decisions, usage, missing }`: `runs.get` + `runs.timeline` + every stored trace with a span carrying `run.id` + the verdicts recorded under those traces' correlation ids + `usage.report` by model in the run's thread over its lifetime. A peer that is not loaded (runs, decisions, usage) lands in `missing` instead of failing the view.
7. `health.list` `{ source?, includeRecovered?, limit? }` → `{ entries: [{ key, source, problem, hint, state, count, firstAt, lastAt, lastError, notifiedAt }] }`, newest first; `health.dismiss { key }`; `health.report` (internal) folds a failure into its `source|problem` row; with `notifyEveryMillis` (a check that measured a condition, not a transient failure) the first report notifies at once and a streak still failing notifies again once per window.

8. `usage.import` `{ source: 'dsh', path?, dryRun? }` → `{ source, path, dryRun, total, imported, skipped, excluded, from, to, inputTokens, cachedTokens, cacheWriteTokens, outputTokens, reasoningTokens, costMicros }`: reads DSH's usage database (`<DSH_HOME>/plugins/usage/usage.db`, override with `path`) read-only and stores each request that recorded tokens as an entry: provider folded from DSH's route id (`claude_work…` → `claude-code`, `codex…` → `codex`, `opencode-go…`, `github-copilot…`, `mistral…`, `vibe…` → `vibe-cli`, `commandcode`, `deepseek`, an unknown route its own id), the DSH route beside it as `account`, model `<provider>/<dsh model>`, participant `agent:dsh`, thread `dsh:<session id>`, project from the session's cwd (`<repo>-threads/<thread>` resolves to `<repo>`), purpose `agent` for agent and subagent steps and `compaction`, `other` for title, memory and the rest, status `ok`/`failed`/`aborted` as `succeeded`/`failed`/`aborted`, stop reason or error code as `reason`, and cost from DSH's own list-price bands (`route_rates`; a route DSH never priced stores cost 0 with `measured: false`). Each entry keeps its DSH request id under `(source, source_id)`, a unique key added by migration `009`, so a rerun imports only what was never there and `dryRun` reports the counts without writing. A file that is not a DSH usage database fails with `UsageImportFailure` naming the missing tables and the fix.

### Hourly usage

`--by hour` totals each UTC hour under the hour's start: a day of spend reads as one row per hour it was made in. The key
is that start in epoch milliseconds, printed as the ISO hour (`2026-12-01T09:00Z`). Only the store derives it, by
integer division of `at` on the SQL store (`CAST((at / 3600000) * 3600000 AS TEXT)`, no `strftime`, so SQLite, Postgres
and D1 agree) and `Math.floor(at / 3600000) * 3600000` in memory, so both stores answer the same rows. Buckets are UTC;
a machine or host dimension needs a recorded host and is not one of them.

Recorded on a scratch home (2026-12-01):

```console
$ notre usage --by hour --since 24h
hour             	  calls	      in	     out	         cached (hit)	   cost	  estimated
2026-12-01T09:00Z	3 calls	16820 in	3490 out	9216 cached (55% hit)	$0.1601
2026-12-01T10:00Z	2 calls	 7600 in	1800 out	4608 cached (61% hit)	$0.0652	1 estimated
2026-12-01T11:00Z	1 calls	 2100 in	 640 out	1024 cached (49% hit)	$0.0210
2026-12-01T12:00Z	1 calls	 3000 in	 720 out	2048 cached (68% hit)	$0.0300
```

The store's own reads are not traced: a call to `traces.list` or `traces.get` writes no span, so a page that refreshes the trace list never pushes the work it looks for out of its newest window. Helper checks that run outside an operation carry no span of their own for the same reason (the operation's span covers them).

All of them are exposed on every channel (`plugins/mcp/src/harness-exposures.ts` holds their render specs): `notre traces list`, `notre traces get <trace>`, `notre runs inspect <run>`, `notre health list`, `notre health dismiss --key …`, MCP tools, agent tools and Settings › Traces in the web UI (`apps/web/src/web/views/traces*.ts`, lazy). Recorded output: `plugins/observability/artifacts/{traces-list,traces-get,runs-inspect,health-list,health-inbox}.txt`; screenshots: `plugins/observability/artifacts/traces-{desktop,phone}-*.png`.

### The Usage page

Observe › Usage copies dshfiles' Usage page: four tabs (Overview, Quota, Requests, Tools) under one filter bar whose
range, grain, group and purpose live in the URL; totals with the change against the previous period; stacked bars over
time with an "Other" bucket past six series (OpenAI's usage dashboard); the fan of curves showing where the spend went;
a sortable distribution table; a daily calendar; token split, cache hit ratio, requests and failures, and TTFT and
duration percentiles; top threads by cost; and a searchable request log, which Cursor users missed when it left their
dashboard. Quota shows each account's windows beside what it cost in the window; Tools reads the trace store's
operations. Three things none of those pages do:

1. One read (`usage.dashboard`) feeds the page, the CLI, MCP and agents, so every caller sees the figures the charts draw.
2. Day bars break at the reader's midnight (`utcOffsetMinutes`), not at UTC midnight.
3. Failures are recorded by the models plugin with a typed reason (`rate-limited`, `overloaded`), not inferred from logs.

There is no CSV export in the page: every read is a CLI and MCP tool with `--json`. Drilling a bar down to the minute is
not built; the hour grain covers it.

### Runtime config

```jsonc
{
  "plugins": {
    "builtin": {
      // Off by default (a span costs ~5x a direct call). The store is on whenever tracing is.
      "tracing": {
        "enabled": true,
        "config": {
          "store": { "maxSpans": 5000, "maxAgeHours": 168, "maxQueue": 4096 },
          "otlp": {
            "endpoint": "http://localhost:4318",
            "headers": { "authorization": "secret:OTLP_TOKEN" },
            "exportIntervalMillis": 5000,
            "maxBatchSize": 512,
            "maxQueue": 4096,
            "retries": 3,
          },
          "includeDatabase": false,
        },
      },
      // Allowed verdicts next to denials: off unless set, sampled per call.
      "decisions": { "config": { "allowed": { "samplePercent": 10 } } },
      // On by default; costs nothing until something fails.
      "health": { "config": { "notifyAfter": 3, "maxEntries": 500 } },
    },
  },
}
```

OTLP header values must be `secret:ALIAS` references; they are resolved server-side when the plugin loads and never stored in config.

## Use

```ts
import { layer as kernelLayer } from '@notrecode/kernel/kernel'
import { Layer } from 'effect'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { decisionRing, makeDecisionsPlugin, sqlUsageStore, tracerLayer, tracingPlugin, usagePlugin } from '@notrecode/observability'

const plugins = [tracingPlugin, usagePlugin, makeDecisionsPlugin()]

// Entry point: provide the store, the decision ring and (optionally) an exporter once.
const services = Layer.mergeAll(
  sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: 'notrecode.db' }))),
  decisionRing({ capacity: 512 }),
  tracerLayer({ export: span => otelBatcher.push(span) }),
)
const app = kernelLayer(plugins).pipe(Layer.provideMerge(services))
```

A model plugin calls `invoke(usageRecord, { … })` after each provider call, with `measured: false` when it estimated tokens.

## Design decisions (from the retired spike)

1. **Tracing is a plugin.** Without `tracingPlugin`, `kernel.explain(op).direct` stays `true`: an operation nobody extends compiles to its implementation (tested). The bench keeps the spike's numbers: `usage.report` 770–779 ns/call direct, 4 333–4 421 ns with tracing and Effect's default tracer (`node plugins/observability/bench/tracing.ts`, Apple M4, Node 24.11.1, two runs; the spike's bench interleaved with them measured 720–824 and 4 027–4 048 ns).
2. **Spans carry identities, not payloads**: operation id, participant, correlation, scope, `plan.identity` of the pin that served a durable run.
3. **Verdicts go through the kernel's `DecisionLog`.** Guards only return a verdict; the kernel records every non-allow verdict with the contribution id (e.g. `budgets/spend` from `@notrecode/budgets`). `decisionRing` is a `DecisionLog` that keeps them for `decisions.recent`.
4. **Budgets left this package** for [`@notrecode/budgets`](../budgets/README.md): its guard reads running totals projected from `usage.record` facts instead of one `usage.report` per call (4.2–4.7 ms per call at 20 000 entries against 17–23 µs, its bench).
5. **Exporter seam is Effect's `Tracer`.** `exportingTracer` subclasses `NativeSpan` and hands each ended span to `SpanExporter.export` as a `FinishedSpan` (ids, timing, attributes, status). An OpenTelemetry plugin implements `SpanExporter`, or replaces the `Tracer` layer entirely.
6. **The SQL store migrates itself** with a local helper that writes the same `_migrations (plugin, id)` ledger as the storage plugin's `migrate`, so switching to the shared helper later keeps applied migrations applied.
7. **`@notrecode/observability/usage` and `@notrecode/observability/decisions`** export the usage and decision-log contracts without the SQLite store; `usage.record` and `usage.report` live in `@notrecode/runtime-contracts/usage`, which a hosted profile records through without this plugin.
8. **The tracing plugin installs its own tracer** (`Effect.withTracer` inside its `around`) when a store or exporter is configured, so no entry point wiring is needed and every span inside a call (runs' `run activity`, `model call`, …) lands in the same trace. An operation span whose parent is a span of another tracer (a server's long-lived connection span) starts its own trace; a propagated `ExternalSpan` parent is kept, so distributed traces continue (`trace-store.test.ts`). Interrupt-only exits (a closed subscription) end `ok`.
9. **OTLP: adopt the encoding, own the batcher.** Effect 4.1's `effect/observability` provides the OTLP/HTTP JSON wire format (`OtlpSerialization.layerJson`, `OtlpResource`); its `OtlpExporter` only logs failures and forks one export per full batch, so the exporter here is a small bounded batcher (`maxQueue` dropping queue, one request in flight, bounded retries) that reports failed batches and dropped spans to `health.report` and flushes on unload. Metrics export is not built: Effect's `OtlpMetrics` reads the global metric registry, which notrecode does not feed yet.
10. **`effect/sql` spans are dropped by default** (`includeDatabase: false`): a single `agent.turn` writes ~80 operation and work spans but several hundred with every query. A dropped span's children become roots of the tree (rare: an operation called inside a SQL transaction).
11. **The run inspector joins by identity, not payload.** Spans of mutations carry `run.id` from their input's `runId`; the inspector finds traces by it and verdicts by the traces' `correlation.id`. Usage has no run id, so it is the run thread's usage over the run's lifetime (concurrent runs in one thread share it).
12. **Allowed verdicts are opt-in at the sink.** The kernel asks `DecisionLog.recordsAllowed()` once per guarded call and records `Allow` verdicts only when it answers true (`packages/kernel/src/plan.ts`); `decisionRing` answers true while a decisions plugin with `allowed` is loaded and keeps a deterministic per-call sample (FNV of correlation, operation and guard). Unloading restores the previous policy unless a newer generation replaced it.
13. **Health folds, notifies once, and is reversible.** One row per `source|problem`; `count` grows within a failing streak; the `notifyAfter`-th failure sends one inbox notification (when the inbox is loaded); a `recovered` report ends the streak; `health.dismiss` removes a row. A report with `notifyEveryMillis` skips `notifyAfter` and notifies once per window instead (title `<source>: <problem>`, the measurement from `error` in the body); `notifyAfter: 0` still silences it. Reporters today: `usage.record` failures in models and external agent turns, inbox observer taps and deliveries, OTLP export, the trace store, the runs plugin's daily retention sweep and its storage check (`runs.storage`, windowed: [runs](../runs/README.md#retention-and-storage); `test/run-storage.test.ts`).

14. **An import is keyed by its source id, and its costs stay DSH's list prices.** `usage.import` never matches a live-recorded row (they keep `source` null) and never re-prices old calls at today's rates: it reads DSH's stored band rates, marks a route DSH never priced `measured: false` so the estimated-call count is honest, and keeps DSH's route id in `account` so a person can still tell which subscription paid. The DSH reader opens the other app's database with `SqlitePlatform.open({ readonly: true })`, so it runs on Node and Bun and never writes DSH's file. Tests: [test/usage-import.test.ts](test/usage-import.test.ts) (a fixture DSH database: mapping, cost, dry run, idempotent rerun, and a foreign database's refusal).

## Open

1. `DecisionLog` is read from the invoking fiber, so `decisionRing` must be provided where callers run (the entry point); a plugin cannot install it. A kernel seam for plugin-provided decision sinks would remove that wiring.
2. Detached `observe` taps of plugins other than the inbox still only fail into the fiber's default logging: the kernel has no observer-failure hook. The inbox's taps, models' and external agents' `usage.record` and the tracing exporters report to health; `sqlDecisionRing`'s write failures only log (it is a layer, not a plugin, so it has no kernel).
3. No OTLP metrics or logs export (decision 9).
4. Swap the local `migrate` for `@notrecode/storage-sqlite`'s once it lands.
5. The retired spike's provider fallback attribution (`fallback.from`, `model.provider`) belongs to `plugins/models`; the span is ready for those attributes.
6. Trace retention cuts by span, so the oldest trace can be partial; the tree shows what is left.
