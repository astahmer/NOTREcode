import { Cause, type Exit, Option, Tracer } from 'effect'

/** What an exporter receives once a span ends: identities, timing and attributes, never the span object itself. */
export interface FinishedSpan {
  readonly name: string
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId: string | undefined
  /** The name of the work that made it (`op runs.get`, `delegation stalled sweep`): known here even when that span never ends. */
  readonly parentName?: string | undefined
  /** The name of the work around it that is not traced here (`operation invoke`), when no traced work made it. */
  readonly outerName?: string | undefined
  readonly startTimeNanos: bigint
  readonly endTimeNanos: bigint
  readonly attributes: ReadonlyMap<string, unknown>
  readonly status: 'ok' | 'error'
}

/**
 * The exporter seam. An OpenTelemetry (or log, or file) exporter plugin implements `export` and the entry point
 * provides `tracerLayer(exporter)`. `export` runs synchronously when a span ends: batch and ship asynchronously
 * inside the exporter, and never throw.
 */
export interface SpanExporter {
  readonly export: (span: FinishedSpan) => void
}

const interrupted = (exit: Exit.Exit<unknown, unknown>) => exit._tag === 'Failure' && Cause.hasInterruptsOnly(exit.cause)

class ExportingSpan extends Tracer.NativeSpan {
  readonly #exporter: SpanExporter
  readonly #outerName: string | undefined

  constructor(options: ConstructorParameters<typeof Tracer.NativeSpan>[0], exporter: SpanExporter, outerName: string | undefined) {
    super(options)
    this.#exporter = exporter
    this.#outerName = outerName
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit)
    this.#exporter.export({
      name: this.name,
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: Option.getOrUndefined(Option.map(this.parent, parent => parent.spanId)),
      parentName: Option.getOrUndefined(Option.flatMap(this.parent, parent => (parent._tag === 'Span' ? Option.some(parent.name) : Option.none()))),
      outerName: this.#outerName,
      startTimeNanos: this.startTime,
      endTimeNanos: endTime,
      // Marked, so durations leave out a call its caller stopped waiting for (a card's timeout) instead of timing the wait.
      attributes: interrupted(exit) ? new Map([...this.attributes, ['exit.interrupted', true]]) : new Map(this.attributes),
      // `exit.outcome`: the operation ended with an error it names as a planned outcome (see `Operation.outcomes`).
      // A subscriber closing its stream interrupts it: that is how it ends, not a failure (Effect's OTLP tracer agrees).
      status: exit._tag === 'Success' || Cause.hasInterruptsOnly(exit.cause) || this.attributes.has('exit.outcome') ? 'ok' : 'error',
    })
  }
}

/**
 * Effect's native tracer, plus a hand-off of every ended span to `exporter`. A span whose parent is another tracer's
 * native span (a server's long-lived connection span, which this exporter never sees) starts its own trace, or every
 * call over that connection would join one endless trace, and keeps that span's name as its `outerName`; a propagated `ExternalSpan` parent is kept.
 * `context` runs each step of a fiber under this tracer: how the stop recorder sees what holds the thread.
 */
export const exportingTracer = (exporter: SpanExporter, context?: Tracer.Tracer['context']): Tracer.Tracer =>
  Tracer.make({
    ...(context === undefined ? {} : { context }),
    span: options => {
      const parent = Option.getOrUndefined(options.parent)
      if (parent?._tag !== 'Span' || parent instanceof ExportingSpan) return new ExportingSpan(options, exporter, undefined)
      return new ExportingSpan({ ...options, parent: Option.none() }, exporter, parent.name)
    },
  })
