import { contributeEach } from '@notrecode/kernel/contribution'
import { principalOf } from '@notrecode/kernel/delegation'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { CurrentPin } from '@notrecode/kernel/pin'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Context, Effect, Option, Schema, Stream, Tracer } from 'effect'
import { Statement } from 'effect/sql'
import { jsonByteSize } from './json-size.ts'

/** A type alias, not an interface, so it stays assignable to Effect's `Record<string, unknown>` span attributes. */
type OperationSpanAttributes = {
  'operation.id': string
  'participant.id': string
  'participant.kind': string
  'correlation.id': string
  /** The surface the call arrived on (`web`, `cli`, `tui`); absent for work the server does on its own. */
  channel?: string
  /** The person at the root of the chain a delegated participant acts for; absent when it acts for nobody. */
  'principal.id'?: string
  'scope.thread'?: string
  'scope.project'?: string
  /** The content address of the pinned plugin set that served a durable run. */
  'plan.identity'?: string
  /** The run a mutation acts on (its input's `runId`), so `runs.inspect` finds the calls that drove it. */
  'run.id'?: string
}

/** The one input field that names the run a call acts on, decoded once at the contribution's boundary. */
const RunInput = Schema.Struct({ runId: Schema.String })
const decodeRunInput = Schema.decodeUnknownOption(RunInput)
const decodeTagged = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))

/**
 * Names the error a call ended with: `exit.outcome` when its operation names it as an outcome, which the exporter keeps
 * ok, else `exit.error`, which the hourly totals keep after the span is gone.
 */
const markOutcome = (outcomes: ReadonlyArray<string>) => (error: unknown) =>
  Option.match(decodeTagged(error), {
    onNone: () => Effect.void,
    onSome: tagged => Effect.annotateCurrentSpan(outcomes.includes(tagged._tag) ? 'exit.outcome' : 'exit.error', tagged._tag),
  })

/** One context read gives the caller and, for a durable run, the pinned plan identity that served it. */
const attributesOf = (operation: { readonly id: string; readonly kind: string }, context: Context.Context<never>, runId: Option.Option<string>) => {
  const invocation = Context.get(context, CurrentInvocation)
  const pin = Context.get(context, CurrentPin)
  const attributes: OperationSpanAttributes = {
    'operation.id': operation.id,
    'participant.id': invocation.participant.id,
    'participant.kind': invocation.participant.kind,
    'correlation.id': invocation.correlationId,
  }
  if (invocation.channel !== undefined) attributes.channel = invocation.channel
  if (invocation.scope.thread) attributes['scope.thread'] = invocation.scope.thread
  if (invocation.scope.project) attributes['scope.project'] = invocation.scope.project
  if (invocation.participant.onBehalfOf !== undefined) attributes['principal.id'] = principalOf(invocation.participant).id
  if (pin) attributes['plan.identity'] = pin.identity
  if (Option.isSome(runId)) attributes['run.id'] = runId.value
  return attributes
}

/**
 * A call's answer size as JSON, the count Usage → Tools totals per operation. Measured on the typed answer, so it is
 * the wire size give or take how a schema encodes dates and options; an answer JSON cannot hold (a `bigint`) is left
 * unmeasured rather than guessed.
 */
const annotateOutputBytes = <Answer>(answer: Answer) =>
  Effect.suspend(() => {
    try {
      return Effect.annotateCurrentSpan('output.bytes', jsonByteSize(answer))
    } catch {
      return Effect.void
    }
  })

/**
 * The `around` contribution: with `tracer`, spans go to it (and nested work too); without, to the caller's `Tracer`.
 * `skip` names operations whose calls are not traced at all: reading the trace store must not write to it, or a page
 * that refreshes `traces.list` fills the newest window with the watcher and pushes out the work it looks for.
 * `statements` runs a database statement under its own span instead of its sender's, which `effect/sql` leaves off:
 * without it the stop recorder can say who sent a slow statement, but not which one it was.
 */
export const spanContribution = (tracer: Tracer.Tracer | undefined, skip: ReadonlyArray<string> = [], statements = false) =>
  contributeEach({
    select: operation => !skip.includes(operation.id),
    build: operation => ({
      phase: 'around',
      name: 'span',
      band: 'outermost',
      wrap: next => input => {
        const outcomes = operation.outcomes ?? []
        const run = next(input)
        const name = `op ${operation.id}`
        // Reads (`runs.get`, `runs.inspect`, `runs.watch`) look at a run without driving it.
        const runId = operation.kind === 'mutation' ? Option.map(decodeRunInput(input), decoded => decoded.runId) : Option.none<string>()
        if (Effect.isEffect(run)) {
          const traced = Effect.flatMap(Effect.context<never>(), context =>
            Effect.withSpan(Effect.tapError(Effect.tap(run, annotateOutputBytes), markOutcome(outcomes)), name, {
              attributes: attributesOf(operation, context, runId),
            }),
          )
          const named = statements ? Effect.provideService(traced, Statement.SpanPropagationEnabled, true) : traced
          return tracer === undefined ? named : Effect.withTracer(named, tracer)
        }
        const traced = Stream.unwrap(
          Effect.map(Effect.context<never>(), context =>
            Stream.withSpan(Stream.tapError(run, markOutcome(outcomes)), name, { attributes: attributesOf(operation, context, runId) }),
          ),
        )
        const named = statements ? Stream.provideService(traced, Statement.SpanPropagationEnabled, true) : traced
        return tracer === undefined ? named : Stream.provideService(named, Tracer.Tracer, tracer)
      },
    }),
  })

/** Spans only, to whatever `Tracer` the caller provides: no store, no exporter, no operations. */
export const tracingPlugin = definePlugin({ id: 'tracing', version: '1.0.0', setup: Effect.succeed([spanContribution(undefined)]) })
