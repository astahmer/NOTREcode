import { OperationFailed, ResolutionError } from '@notrecode/kernel/errors'
import { type Participant } from '@notrecode/kernel/invocation'
import { type OperationDef } from '@notrecode/kernel/operation'
import { ProtocolError, type TransportClient } from '@notrecode/transport/client'
import type { ReplayConnectionInterface, ReplayDivergence } from '@notrecode/replay'
import { Effect, Layer, Predicate, Schema, Stream } from 'effect'
import { KernelClient } from '@notrecode/web-plugin/client'

/**
 * The page's connection, over a recording instead of a socket (`@notrecode/replay`). Everything the live page calls goes
 * through the same `TransportClient` the shell provides as `KernelClient`, so the real views, Commands and Subscriptions
 * run unchanged: the replay's strict offline scheduler plays back the recorded answers and a missing, extra or reordered
 * record stops the run where the recording and the page disagree. Nothing here can reach a kernel, a socket, a process
 * or a file, and the live-only surfaces (`generations`, `status`, `protocol`, `backlog`) report that there is no
 * connection rather than inventing one.
 */

/** Who a playback reads as. An archive records no identity, and a capture never carries one, so a replay is a viewer. */
export const replayParticipant: Participant = { id: 'replay', kind: 'human' }

const isDivergence = (error: unknown): error is ReplayDivergence => Predicate.hasProperty(error, '_tag') && error._tag === 'ReplayDivergence'

const isRecordedFailure = (error: unknown): error is OperationFailed => Schema.is(OperationFailed)(error)

/**
 * A divergence is not a wire error: the page's client can only fail with one of its own. It becomes the resolution
 * failure the system already uses for "this call has no answer here" (`ResolutionError`, `MissingImpl`), and its message
 * names the shape of the disagreement — the kind, the field path and the record's seq — never a payload value.
 */
const divergenceFailure = (operationId: string, divergence: ReplayDivergence): ResolutionError =>
  new ResolutionError({
    operationId,
    kind: 'MissingImpl',
    involved: ['replay', operationId],
    message: `the replay diverged at ${divergence.path} (${divergence.kind}${divergence.seq === undefined ? '' : `, seq ${divergence.seq}`})`,
    hint: divergence.hint,
  })

/**
 * A recorded failure is the operation's own error, encoded: the live client decodes it the same way, so the page's
 * `describeError` gets the plugin's tag and hint instead of the wire wrapper. A recording that no longer decodes through
 * this build's Schema is a contract drift, never a made-up value.
 */
const recordedFailure = <I, O, E, K extends 'query' | 'mutation' | 'stream' | 'subscription'>(
  operation: OperationDef<I, O, E, K>,
  failure: OperationFailed,
): Effect.Effect<never, E | ProtocolError> => {
  const schema = operation.error
  if (schema === undefined)
    return Effect.fail(
      new ProtocolError({
        kind: 'contract',
        message: `${operation.id}: the recording failed with an error, but this build's ${operation.id} declares no error Schema`,
      }),
    )
  return Schema.decodeUnknownEffect(Schema.toCodecJson(schema))(failure.error).pipe(
    Effect.mapError(
      () =>
        new ProtocolError({
          kind: 'contract',
          message: `${operation.id}: the failure this recording holds does not match this build's error Schema`,
        }),
    ),
    Effect.flatMap(error => Effect.fail(error)),
  )
}

const atCall = <A, E>(operationId: string, effect: Effect.Effect<A, E | ReplayDivergence>): Effect.Effect<A, E | ResolutionError> =>
  Effect.catchIf(effect, isDivergence, (divergence: ReplayDivergence) => Effect.fail(divergenceFailure(operationId, divergence)))

export interface ReplayTransportOptions {
  /** The strict offline connection `replayConnection` built from a validated archive. */
  readonly connection: ReplayConnectionInterface
  /** Who the page reports as the reader; defaults to {@link replayParticipant}. */
  readonly participant?: Participant
}

/** The `TransportClient` a page under playback provides as `KernelClient`. */
export const replayTransport = (options: ReplayTransportOptions): TransportClient => ({
  participant: options.participant ?? replayParticipant,
  invoke: (operation, input) =>
    options.connection.invoke(operation, input).pipe(
      Effect.catchIf(isRecordedFailure, failure => recordedFailure(operation, failure)),
      Effect.catchIf(isDivergence, (divergence: ReplayDivergence) => Effect.fail(divergenceFailure(operation.id, divergence))),
    ),
  invokeById: (operationId, input) => atCall(operationId, options.connection.invokeEncoded(operationId, input)),
  stream: (operation, input) =>
    options.connection.stream(operation, input).pipe(
      Stream.catchIf(isRecordedFailure, failure => Stream.fromEffect(recordedFailure(operation, failure))),
      Stream.catchIf(isDivergence, (divergence: ReplayDivergence) => Stream.fail(divergenceFailure(operation.id, divergence))),
    ),
  // A recording has no connection to report on: no generation to follow, no status to show, no window to fill.
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(0),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

/** The layer a playback runs the page's Commands and Subscriptions under, in place of the shell's live client. */
export const replayKernel = (transport: TransportClient): Layer.Layer<KernelClient> => Layer.succeed(KernelClient, KernelClient.of(transport))
