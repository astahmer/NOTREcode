import { contributeEach } from '@notrecode/kernel/contribution'
import { principalOf } from '@notrecode/kernel/delegation'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { CurrentPin } from '@notrecode/kernel/pin'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Context, Effect, Option, Schema, Stream, Tracer } from 'effect'

/** A type alias, not an interface, so it stays assignable to Effect's `Record<string, unknown>` span attributes. */
type OperationSpanAttributes = {
  'operation.id': string
  'participant.id': string
  'participant.kind': string
  'correlation.id': string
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
  if (invocation.scope.thread) attributes['scope.thread'] = invocation.scope.thread
  if (invocation.scope.project) attributes['scope.project'] = invocation.scope.project
  if (invocation.participant.onBehalfOf !== undefined) attributes['principal.id'] = principalOf(invocation.participant).id
  if (pin) attributes['plan.identity'] = pin.identity
  if (Option.isSome(runId)) attributes['run.id'] = runId.value
  return attributes
}

/** UTF-8 size of JSON text without a second copy of it. */
const utf8Length = (text: string): number => {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      index += 1
    } else bytes += 3
  }
  return bytes
}

/**
 * A call's answer size as JSON, the count Usage → Tools totals per operation. Measured on the typed answer, so it is
 * the wire size give or take how a schema encodes dates and options; an answer JSON cannot hold (a `bigint`) is left
 * unmeasured rather than guessed.
 */
const annotateOutputBytes = <Answer>(answer: Answer) =>
  Effect.suspend(() => {
    try {
      const text = JSON.stringify(answer)
      return Effect.annotateCurrentSpan('output.bytes', text === undefined ? 0 : utf8Length(text))
    } catch {
      return Effect.void
    }
  })

/**
 * The `around` contribution: with `tracer`, spans go to it (and nested work too); without, to the caller's `Tracer`.
 * `skip` names operations whose calls are not traced at all: reading the trace store must not write to it, or a page
 * that refreshes `traces.list` fills the newest window with the watcher and pushes out the work it looks for.
 */
export const spanContribution = (tracer: Tracer.Tracer | undefined, skip: ReadonlyArray<string> = []) =>
  contributeEach({
    select: operation => !skip.includes(operation.id),
    build: operation => ({
      phase: 'around',
      name: 'span',
      band: 'outermost',
      wrap: next => input => {
        const run = next(input)
        const name = `op ${operation.id}`
        // Reads (`runs.get`, `runs.inspect`, `runs.watch`) look at a run without driving it.
        const runId = operation.kind === 'mutation' ? Option.map(decodeRunInput(input), decoded => decoded.runId) : Option.none<string>()
        if (Effect.isEffect(run)) {
          const traced = Effect.flatMap(Effect.context<never>(), context =>
            Effect.withSpan(Effect.tap(run, annotateOutputBytes), name, { attributes: attributesOf(operation, context, runId) }),
          )
          return tracer === undefined ? traced : Effect.withTracer(traced, tracer)
        }
        const traced = Stream.unwrap(
          Effect.map(Effect.context<never>(), context => Stream.withSpan(run, name, { attributes: attributesOf(operation, context, runId) })),
        )
        return tracer === undefined ? traced : Stream.provideService(traced, Tracer.Tracer, tracer)
      },
    }),
  })

/** Spans only, to whatever `Tracer` the caller provides: no store, no exporter, no operations. */
export const tracingPlugin = definePlugin({ id: 'tracing', version: '1.0.0', setup: Effect.succeed([spanContribution(undefined)]) })
