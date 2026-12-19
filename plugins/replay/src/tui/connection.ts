import type { OperationDef, StreamKind, UnaryKind } from '@notrecode/kernel/operation'
import { ApprovalRequired, InvalidInput, OperationDenied, OperationFailed, PlanDrift, ResolutionError } from '@notrecode/kernel/errors'
import type { CaptureGap, ReplayProjectors } from '@notrecode/replay'
import { Effect, Exit, Option, Schema, Stream } from 'effect'
import type { TuiConnection } from './tui-connection.ts'
import type { TuiRecordWriter } from './writer.ts'

/**
 * The live connection, wrapped so a session can be replayed: {@link recordingConnection} writes every call and answer
 * into an archive, and `archive-connection.ts` serves that archive back as the same `TuiConnection` type, so the runtime,
 * the Commands and the Subscriptions cannot tell a recording from a kernel.
 *
 * A call whose input a projector cannot record whole is not written at all: the capture names the gap and its footer
 * says `incomplete`, rather than a redacted input a replay could never match (rule 4: a visible gap, never a silent one).
 * A call that failed is recorded as its encoded kernel error, so a replay shows what the live session showed — a missing
 * plugin hides a feature rather than turning into a made-up success.
 */

/** The kernel's own errors, which a recording stores encoded: the UI reads them exactly as it does live. */
const KernelFailure = Schema.Union([OperationDenied, ApprovalRequired, ResolutionError, InvalidInput, PlanDrift, OperationFailed])

/** A JSON value a Schema encodes to, or none when this build cannot encode it (an unrecorded call, never a guessed one). */
const encodedOf = <A>(schema: Schema.Codec<A, unknown>, value: A): Effect.Effect<Option.Option<Schema.Json>> =>
  Schema.encodeEffect(Schema.toCodecJson(schema))(value).pipe(
    Effect.map(json => Option.some(json)),
    Effect.catch(() => Effect.succeed(Option.none<Schema.Json>())),
  )

/** The encoded kernel error a call failed with, or none: a plugin's own error shape has no projector, so it is a gap. */
const encodedFailureOf = (error: unknown): Effect.Effect<Option.Option<Schema.Json>> =>
  Schema.is(KernelFailure)(error)
    ? Schema.encodeEffect(Schema.toCodecJson(KernelFailure))(error).pipe(
        Effect.map(json => Option.some(json)),
        Effect.catch(() => Effect.succeed(Option.none<Schema.Json>())),
      )
    : Effect.succeed(Option.none())

export interface RecordingConnectionOptions {
  readonly connection: TuiConnection
  readonly writer: TuiRecordWriter
  readonly projectors: ReplayProjectors
  /** Notes a loss that makes the capture incomplete: an operation no projector covers, or a value it cannot record. */
  readonly gap: (found: CaptureGap) => Effect.Effect<void>
  /** The archive's own call ids: minted by the recorder, so two recordings number their calls the same way. */
  readonly nextCall: Effect.Effect<string>
  /** A unary call just started: the recorder counts it as in flight, so a session can end where nothing is pending. */
  readonly onAsked: (call: string) => Effect.Effect<void>
  readonly onAnswered: (call: string) => Effect.Effect<void>
}

/**
 * The live connection, wrapped so every call and answer lands in the archive. Nothing about the call changes: the same
 * operation, the same input and the same answer (or failure) travel back, so a recorded session behaves exactly like a
 * live one.
 */
export const recordingConnection = (options: RecordingConnectionOptions): TuiConnection => {
  /** Writes a call whose input is already JSON (a typed call encodes first, a call by id is JSON already). */
  const recordEncodedCall = (operationId: string, input: Schema.Json): Effect.Effect<Option.Option<string>> =>
    Effect.gen(function* () {
      // A capture declares no plugin generation and no terminal lease: both are live state of the process that ran the
      // session, not an answer a kernel gave, so the archive leaves them out and a replay pairs with its own lease.
      if (operationId === 'tui.pair' || operationId === 'tui.offers') return Option.none<string>()
      const projection = options.projectors.projectInput({ operation: operationId, input })
      if (projection.kind === 'gap') {
        yield* options.gap(projection.gap)
        return Option.none()
      }
      // A dropped field is redacted to a marker, and a replay comparing the real call against that marker would diverge
      // over a value the projector refused: the call is unrecordable, not replayable-but-redacted.
      const [firstDropped] = projection.dropped
      if (firstDropped !== undefined) {
        yield* options.gap({ operation: operationId, field: firstDropped, reason: 'not-recordable' })
        return Option.none()
      }
      const call = yield* options.nextCall
      yield* options.writer.call(call, operationId, projection.value)

      return Option.some(call)
    })

  /** The recorded call id, or none when the input could not be written whole: the call then travels unrecorded. */
  const recordCall = <A>(operationId: string, schema: Schema.Codec<A, unknown>, input: A): Effect.Effect<Option.Option<string>> =>
    Effect.gen(function* () {
      const encoded = yield* encodedOf(schema, input)
      if (Option.isNone(encoded)) {
        yield* options.gap({ operation: operationId, field: 'input', reason: 'not-recordable' })
        return Option.none()
      }
      return yield* recordEncodedCall(operationId, encoded.value)
    })

  /** Records why an answer could not be written: the footer then says the capture is incomplete for that call. */
  const gapOn = (operationId: string, field: string) => options.gap({ operation: operationId, field, reason: 'not-recordable' })

  const recorded: TuiConnection = {
    channel: options.connection.channel,
    participant: options.connection.participant,
    invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: NoInfer<I>) =>
      Effect.gen(function* () {
        const call = yield* recordCall(operation.id, operation.input, input)
        if (Option.isSome(call)) yield* options.onAsked(call.value)
        const outcome = yield* Effect.result(options.connection.invoke(operation, input))
        if (outcome._tag === 'Failure') {
          if (Option.isNone(call)) return yield* Effect.fail(outcome.failure)
          yield* options.onAnswered(call.value)
          const encoded = yield* encodedFailureOf(outcome.failure)
          if (Option.isSome(encoded)) yield* options.writer.fail(call.value, encoded.value)
          else yield* gapOn(operation.id, 'error')
          return yield* Effect.fail(outcome.failure)
        }
        if (Option.isNone(call)) return outcome.success
        yield* options.onAnswered(call.value)
        const encoded = yield* encodedOf(operation.output, outcome.success)
        if (Option.isNone(encoded)) {
          yield* gapOn(operation.id, 'output')
          return outcome.success
        }
        yield* options.writer.result(call.value, encoded.value)

        return outcome.success
      }),
    stream: <I, O, E>(operation: OperationDef<I, O, E, StreamKind>, input: NoInfer<I>) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const items = options.connection.stream(operation, input)
          const call = yield* recordCall(operation.id, operation.input, input)

          if (Option.isNone(call)) return items
          const id = call.value
          return items.pipe(
            Stream.mapEffect(item =>
              Effect.gen(function* () {
                const encoded = yield* encodedOf(operation.output, item)
                if (Option.isSome(encoded)) yield* options.writer.item(id, encoded.value)
                else yield* gapOn(operation.id, 'item')

                return item
              }),
            ),
            // A stream that ended by itself finished; the one a view closed stopped for its consumer; anything else is a
            // failure the archive cannot replay, so the capture says it lost that call.
            Stream.onExit(exit =>
              Exit.isSuccess(exit)
                ? options.writer.end(id, 'completed')
                : Exit.hasInterrupts(exit)
                  ? options.writer.cancel(id)
                  : Effect.andThen(gapOn(operation.id, 'error'), options.writer.cancel(id)),
            ),
          )
        }),
      ),
    invokeEncoded: (operationId, input) =>
      Effect.gen(function* () {
        const call = yield* recordEncodedCall(operationId, input)
        if (Option.isSome(call)) yield* options.onAsked(call.value)
        const outcome = yield* Effect.result(options.connection.invokeEncoded(operationId, input))
        if (outcome._tag === 'Failure') {
          if (Option.isNone(call)) return yield* Effect.fail(outcome.failure)
          yield* options.onAnswered(call.value)
          const encoded = yield* encodedFailureOf(outcome.failure)
          if (Option.isSome(encoded)) yield* options.writer.fail(call.value, encoded.value)
          else yield* gapOn(operationId, 'error')
          return yield* Effect.fail(outcome.failure)
        }
        if (Option.isNone(call)) return outcome.success
        yield* options.onAnswered(call.value)
        if (Schema.is(Schema.Json)(outcome.success)) yield* options.writer.result(call.value, outcome.success)
        else yield* gapOn(operationId, 'output')

        return outcome.success
      }),
    streamEncoded: (operationId, input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const items = options.connection.streamEncoded(operationId, input)
          const call = yield* recordEncodedCall(operationId, input)

          if (Option.isNone(call)) return items
          const id = call.value
          return items.pipe(
            Stream.mapEffect(item =>
              Effect.gen(function* () {
                if (Schema.is(Schema.Json)(item)) yield* options.writer.item(id, item)
                else yield* gapOn(operationId, 'item')

                return item
              }),
            ),
            Stream.onExit(exit =>
              Exit.isSuccess(exit)
                ? options.writer.end(id, 'completed')
                : Exit.hasInterrupts(exit)
                  ? options.writer.cancel(id)
                  : Effect.andThen(gapOn(operationId, 'error'), options.writer.cancel(id)),
            ),
          )
        }),
      ),
    close: options.connection.close,
  }
  // A generation is live state a replay does not carry: the shell keeps its own list, so the property stays absent.
  const generations = options.connection.generations
  return generations === undefined ? recorded : { ...recorded, generations }
}
