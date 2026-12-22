import { Context, Duration, Effect, Layer, Queue, Schedule, Schema, type Scope } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { OtlpResource, OtlpSerialization, type OtlpTracer } from 'effect/observability'
import type { FinishedSpan, SpanExporter } from './tracer-exporter.ts'

export interface OtlpExporterOptions {
  /** The collector base URL (`http://localhost:4318`); spans go to `<endpoint>/v1/traces`. A URL ending in `/v1/traces` is used as is. */
  readonly endpoint: string
  /** Resolved header values (`authorization`, `x-honeycomb-team`, …). The runtime resolves `secret:` references before this. */
  readonly headers?: Readonly<Record<string, string>>
  readonly serviceName?: string
  /** How long spans wait for a fuller batch before they are posted. Default 5000 ms. */
  readonly exportIntervalMillis?: number
  /** Spans per request; a full batch is posted at once. Default 512. */
  readonly maxBatchSize?: number
  /** Spans waiting to be posted; beyond it new spans are dropped and counted. Default 4096. */
  readonly maxQueue?: number
  /** Retries of one failed request, exponential from 500 ms. Default 3. */
  readonly retries?: number
  /** Bounds the final flush when the plugin unloads. Default 3000 ms. */
  readonly shutdownTimeoutMillis?: number
  /** HTTP to the collector. Default the platform `fetch`. */
  readonly http?: Layer.Layer<HttpClient.HttpClient>
  /** Told about each failed batch and the first success after a failure (the health plugin, in the runtime). */
  readonly onOutcome?: (outcome: OtlpOutcome) => Effect.Effect<void>
}

export type OtlpOutcome =
  | { readonly _tag: 'Exported'; readonly spans: number; readonly afterFailure: boolean }
  | { readonly _tag: 'Failed'; readonly spans: number; readonly error: string }
  | { readonly _tag: 'Dropped'; readonly spans: number }

const tracesUrl = (endpoint: string) => (endpoint.replace(/\/+$/u, '').endsWith('/v1/traces') ? endpoint : `${endpoint.replace(/\/+$/u, '')}/v1/traces`)

const isBigInt = Schema.is(Schema.BigInt)

/** The boundary where a span attribute value becomes an OTLP one: JSON has no `bigint`, so a count goes as a string. */
const toOtlpAttributeValue = (value: unknown) => (isBigInt(value) ? value.toString() : value)

const toOtlpSpan = (span: FinishedSpan) => ({
  traceId: span.traceId.padStart(32, '0'),
  spanId: span.spanId,
  parentSpanId: span.parentSpanId,
  name: span.name,
  kind: 1,
  startTimeUnixNano: String(span.startTimeNanos),
  endTimeUnixNano: String(span.endTimeNanos),
  attributes: OtlpResource.entriesToAttributes([...span.attributes].map(([key, value]): [string, unknown] => [key, toOtlpAttributeValue(value)])),
  droppedAttributesCount: 0,
  events: [],
  droppedEventsCount: 0,
  status: span.status === 'ok' ? { code: 1 as const } : { code: 2 as const },
  links: [],
  droppedLinksCount: 0,
})

/**
 * A `SpanExporter` that posts OTLP/HTTP JSON (Effect's `OtlpSerialization.layerJson` wire format) to a collector. Bounded:
 * at most `maxQueue` spans wait, one request is in flight, a failed batch is retried `retries` times and then dropped
 * and reported through `onOutcome`, so a dead collector costs a fixed amount of memory and never blocks a call.
 * The scope that builds it flushes what is queued when it closes, bounded by `shutdownTimeoutMillis`.
 */
export const makeOtlpExporter = Effect.fn('otlp exporter make')(function* (options: OtlpExporterOptions): Effect.fn.Return<SpanExporter, never, Scope.Scope> {
  const http = yield* Layer.build(options.http ?? FetchHttpClient.layer)
  const client = Context.get(http, HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
  const serialization = yield* Effect.provide(Effect.service(OtlpSerialization.OtlpSerialization), OtlpSerialization.layerJson)
  const resource = OtlpResource.make({ serviceName: options.serviceName ?? 'notrecode', attributes: {} })
  const scope = { name: 'notrecode', version: '1.0.0' }
  const maxBatch = Math.max(1, options.maxBatchSize ?? 512)
  const interval = Duration.millis(Math.max(0, options.exportIntervalMillis ?? 5_000))
  const pending = yield* Queue.dropping<FinishedSpan>(Math.max(1, options.maxQueue ?? 4_096))
  const request = HttpClientRequest.post(tracesUrl(options.endpoint), { headers: options.headers ?? {} })
  const report = options.onOutcome ?? (() => Effect.void)
  let failing = false
  let dropped = 0

  const post = (spans: ReadonlyArray<FinishedSpan>) => {
    const data: OtlpTracer.TraceData = { resourceSpans: [{ resource, scopeSpans: [{ scope, spans: spans.map(toOtlpSpan) }] }] }
    return client.execute(HttpClientRequest.setBody(request, serialization.traces(data))).pipe(
      Effect.flatMap(response => response.arrayBuffer),
      Effect.retry({ schedule: Schedule.exponential('500 millis'), times: Math.max(0, options.retries ?? 3) }),
      Effect.withTracerEnabled(false),
      // Under the setup fiber's tracer, never the exporting one: an export never exports itself.
      Effect.withSpan('otlp export', { attributes: { spans: spans.length } }),
      Effect.matchCauseEffect({
        onSuccess: () => {
          const exported = report({ _tag: 'Exported', spans: spans.length, afterFailure: failing })
          failing = false
          return exported
        },
        onFailure: cause => {
          failing = true
          return report({ _tag: 'Failed', spans: spans.length, error: String(cause).slice(0, 500) })
        },
      }),
    )
  }

  const reportDropped = Effect.suspend(() => {
    if (dropped === 0) return Effect.void
    const reported = report({ _tag: 'Dropped', spans: dropped })
    dropped = 0
    return reported
  })

  /** Spans the loop holds between taking them and posting: an interrupted sleep hands them back to flush. */
  let inFlight: ReadonlyArray<FinishedSpan> = []

  const exportBatch = Effect.gen(function* () {
    const first = yield* Queue.takeBetween(pending, 1, maxBatch)
    const batch = [...first]
    inFlight = batch
    if (batch.length < maxBatch && Duration.isGreaterThan(interval, Duration.zero)) {
      yield* Effect.sleep(interval)
      batch.push(...(yield* Queue.takeBetween(pending, 0, maxBatch - batch.length)))
      inFlight = batch
    }
    yield* reportDropped
    inFlight = []
    yield* post(batch)
  })

  const flush = Effect.gen(function* () {
    let rest = [...inFlight, ...(yield* Queue.clear(pending))]
    inFlight = []
    yield* reportDropped
    while (rest.length > 0) {
      yield* post(rest.slice(0, maxBatch))
      rest = rest.slice(maxBatch)
    }
  })
  // Registered before the loop: finalizers run in reverse, so the loop stops first and this posts what is left.
  yield* Effect.addFinalizer(() => flush.pipe(Effect.timeoutOption(Duration.millis(options.shutdownTimeoutMillis ?? 3_000)), Effect.asVoid))
  yield* Effect.forkScoped(Effect.forever(exportBatch))

  return {
    export: span => {
      if (!Queue.offerUnsafe(pending, span)) dropped++
    },
  }
})
