import { Effect, Option, Schema } from 'effect'
import type { OperationDenied } from '@notrecode/kernel/errors'
import { ChildRunFailed, RunSuspended } from './contracts.ts'
import { describe, type RunControl } from './run-control.ts'
import { RunScope } from './run-scope.ts'

/** A child's journaled output, with whether its saga has anything to undo (then the parent's compensation runs it). */
const ChildEnvelope = Schema.fromJsonString(Schema.Struct({ value: Schema.optionalKey(Schema.Unknown), compensable: Schema.optionalKey(Schema.Boolean) }))
const decodeChildEnvelope = Schema.decodeUnknownEffect(ChildEnvelope)
const encodeChildEnvelope = Schema.encodeEffect(ChildEnvelope)

/**
 * Starts a child run of `kind` and waits for it, durably: the child is a run of its own (same plugins and thread,
 * `parentRunId` set, listed by `runs.children`), driven inline until it settles or parks; a parked child parks the
 * parent too (`waiting`), and the child settling wakes it, in this process or after a restart. The child's output is
 * journaled in the parent under the child key, so a replay returns it. Cancelling the parent cancels the child; a
 * child that failed or was cancelled fails here with `ChildRunFailed`, and `runs.retry` on the parent retries it.
 * Compensating the parent compensates a completed child. A child kind that declares `startOperation` is refused with
 * `OperationDenied` for a caller whose grant lacks it: starting a child spends what that kind spends.
 */
export const runChild = <I, O>(
  kind: string,
  input: I,
  options: { readonly input: Schema.Codec<I, unknown>; readonly output: Schema.Codec<O, unknown>; readonly key?: string },
): Effect.Effect<O, RunControl | ChildRunFailed | OperationDenied, RunScope> =>
  Effect.gen(function* () {
    const scope = yield* RunScope
    const key = options.key === undefined ? yield* scope.nextChildKey : `child:${options.key}`
    const childRunId = `${scope.runId}/${key}`
    const outputCodec = Schema.toCodecJson(options.output)
    const committed = yield* scope.lookup(key)
    if (Option.isSome(committed)) {
      const envelope = yield* Effect.orDie(decodeChildEnvelope(committed.value))
      if (envelope.compensable === true) yield* scope.registerCompensation(key, () => scope.compensateChild(childRunId))
      return yield* Effect.orDie(Schema.decodeUnknownEffect(outputCodec)(envelope.value))
    }
    // A saga or debug replay never starts a child that did not commit.
    if (scope.mode !== 'forward') return yield* new RunSuspended()
    yield* scope.boundary
    const encodedInput = yield* Effect.orDie(Schema.encodeUnknownEffect(Schema.toCodecJson(options.input))(input))
    const json = yield* Effect.orDie(Schema.decodeUnknownEffect(Schema.Json)(encodedInput))
    // Starting a child run twice reaches the same run: its id is the identity.
    yield* scope.started(key, childRunId, 1, true)
    while (true) {
      const status = yield* scope.child({ childRunId, kind, input: json })
      if (status.state === 'completed') {
        const output = yield* Effect.orDie(Schema.decodeUnknownEffect(outputCodec)(status.output))
        const result = yield* Effect.orDie(encodeChildEnvelope({ value: status.output, compensable: status.compensable }))
        yield* scope.commit(key, childRunId, result, status.compensable)
        return output
      }
      if (status.state === 'failed' || status.state === 'cancelled') {
        const error = new ChildRunFailed({
          childRunId,
          state: status.state,
          reason: status.reason,
          message: `child run ${childRunId} (${kind}) ${status.state}${status.reason === null ? '' : `: ${status.reason}`}`,
        })
        yield* scope.failed(key, childRunId, describe(error), 1)
        return yield* error
      }
      yield* scope.awaitChild(childRunId)
    }
  }).pipe(Effect.withSpan('run child', { attributes: { kind } }))
