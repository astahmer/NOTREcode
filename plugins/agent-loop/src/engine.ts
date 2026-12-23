import { type ResolutionError } from '@notrecode/kernel/errors'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Finish, ModelError, ModelRouteAudit, type ModelRequest, modelsInvoke, type RouteAttemptSink } from '@notrecode/models/contracts'
import type { StoppedBy } from '@notrecode/runs/contracts'
import { Deferred, Effect, Match, type Schema, Stream } from 'effect'

interface ModelAnswer {
  readonly text: string
  readonly reasoning: string
  readonly toolCalls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly params: Schema.Json }>
  readonly finishReason: string | undefined
  /** True when `abort` cut the stream before the model finished. */
  readonly interrupted: boolean
  /** True when `cut` (a `now` steer) ended the stream before the model finished; the turn goes on with a new step. */
  readonly steered: boolean
  /** The provider's Finish: which model answered, with which effort, and the failover it took; absent when the stream was cut. */
  readonly finish: Finish | undefined
}

/** Streams one model call, reporting deltas as they arrive. `abort` cuts the call at once. */
export const callModel = Effect.fn('call model')(function* (input: {
  readonly request: ModelRequest
  readonly as: Invocation
  readonly onText?: (delta: string) => Effect.Effect<void>
  readonly onReasoning?: (delta: string) => Effect.Effect<void>
  readonly abort?: Deferred.Deferred<StoppedBy>
  /** Ends the stream like `abort`, without ending the turn. */
  readonly cut?: Deferred.Deferred<void>
  /**
   * Where the resilience wrappers report every attempted call on this route, in order. Absent, the stream carries no
   * sink and the wrappers skip reporting.
   */
  readonly audit?: RouteAttemptSink
  /**
   * Runs once the stream settles, answered or failed or interrupted, as its own finalizer: the wrappers report inside
   * it, where a reader outside the stream could still see an incomplete list.
   */
  readonly onSettled?: Effect.Effect<void>
  /** Runs on every part the stream delivers, so the step ceiling knows the provider answered something. */
  readonly onPart?: Effect.Effect<void>
}) {
  const kernel = yield* Kernel
  const onPart = input.onPart ?? Effect.void
  let text = ''
  let reasoning = ''
  let finishReason: string | undefined
  let finish: Finish | undefined
  const toolCalls: Array<ModelAnswer['toolCalls'][number]> = []
  const streamed = kernel.stream(modelsInvoke, input.request)
  const audited = input.audit === undefined ? streamed : streamed.pipe(Stream.provideService(ModelRouteAudit, input.audit))
  const parts = input.onSettled === undefined ? audited : audited.pipe(Stream.ensuring(input.onSettled))
  const abort = input.abort
  const cut = input.cut
  const stops = [...(abort === undefined ? [] : [Effect.asVoid(Deferred.await(abort))]), ...(cut === undefined ? [] : [Deferred.await(cut)])]
  yield* (stops.length === 0 ? parts : Stream.interruptWhen(parts, Effect.raceAll(stops))).pipe(
    Stream.runForEach(part => {
      return Effect.andThen(onPart, () =>
        Match.valueTags(part, {
          TextDelta: part => {
            text += part.delta
            return input.onText?.(part.delta) ?? Effect.void
          },
          ReasoningDelta: part => {
            reasoning += part.delta
            return input.onReasoning?.(part.delta) ?? Effect.void
          },
          ToolCall: part => {
            toolCalls.push({ id: part.id, name: part.name, params: part.params })
            return Effect.void
          },
          Finish: part => {
            finishReason = part.reason
            finish = part
            return Effect.void
          },
        }),
      )
    }),
    withInvocation(input.as),
    Effect.catchTag('ResolutionError', (error): Effect.Effect<never, ResolutionError | ModelError> => {
      if (error.kind !== 'MissingImpl' || error.operationId !== modelsInvoke.id) return Effect.fail(error)
      return Effect.fail(
        new ModelError({
          model: input.request.model,
          provider: input.request.model.split('/')[0] ?? '',
          reason: 'invalid-request',
          message: `No configured provider can serve model ${input.request.model}.`,
          hint: 'Run `notre models list` to see available models, or configure the provider and retry.',
        }),
      )
    }),
  )
  const interrupted = finishReason === undefined && abort !== undefined && (yield* Deferred.isDone(abort))
  const steered = finishReason === undefined && !interrupted && cut !== undefined && (yield* Deferred.isDone(cut))

  const answer: ModelAnswer = { text, reasoning, toolCalls, finishReason, interrupted, steered, finish }
  return answer
})
