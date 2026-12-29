import type { OperationDef } from '@notrecode/kernel/operation'
import { KernelClient } from '@notrecode/web-plugin/client'
import type { ClientError, StreamOptions, TransportClient } from '@notrecode/transport/client'
import { Effect, Layer, Schema, Stream } from 'effect'

type WireFailure = { readonly _tag: 'OperationError'; readonly encoded: unknown } | ClientError

interface ErrorContract<E> {
  readonly id: string
  readonly error?: Schema.Codec<E, unknown>
}

export interface FakeOperationHandler {
  readonly operation: string
  readonly invoke: (input: Schema.Json) => Effect.Effect<unknown, WireFailure>
  readonly stream: (input: Schema.Json) => Stream.Stream<unknown, WireFailure>
}

interface FakeKernelCall {
  readonly operation: string
  readonly input: unknown
  readonly replay?: boolean | 'latest'
}

export interface FakeKernelClient {
  readonly layer: Layer.Layer<KernelClient>
  readonly calls: () => ReadonlyArray<FakeKernelCall>
}

// SAFETY: views only read the tag and message of a fake transport refusal; the rest of the real class is absent on purpose.
const notAnswered = (operation: string): ClientError =>
  ({
    _tag: 'OperationDenied',
    operationId: operation,
    reason: `Fake kernel client answers no ${operation}`,
    by: 'fake',
    message: `Fake kernel client answers no ${operation}`,
  }) as unknown as ClientError

const encodeJson = <A>(schema: Schema.Codec<A, unknown>) => Schema.encodeEffect(Schema.toCodecJson(schema))
const decodeJson = <A>(schema: Schema.Codec<A, unknown>) => Schema.decodeUnknownEffect(Schema.toCodecJson(schema))

const toWireFailure = <E>(operation: ErrorContract<E>, error: E): Effect.Effect<WireFailure> =>
  operation.error === undefined
    ? Effect.die(new Error(`Fake kernel client: ${operation.id} declares no error, yet its handler failed`))
    : encodeJson(operation.error)(error).pipe(
        Effect.map((encoded): WireFailure => ({ _tag: 'OperationError', encoded })),
        Effect.orDie,
      )

export const answerOperation = <I, O, E>(
  operation: OperationDef<I, O, E, 'query' | 'mutation'>,
  run: (input: I) => Effect.Effect<O, E>,
): FakeOperationHandler => ({
  operation: operation.id,
  invoke: input =>
    Effect.gen(function* () {
      const decoded = yield* decodeJson(operation.input)(input).pipe(Effect.orDie)
      const output = yield* run(decoded).pipe(Effect.catch(error => Effect.flatMap(toWireFailure(operation, error), Effect.fail)))
      return yield* encodeJson(operation.output)(output).pipe(Effect.orDie)
    }),
  stream: () => Stream.fail(notAnswered(operation.id)),
})

export const streamOperation = <I, O, E>(
  operation: OperationDef<I, O, E, 'stream' | 'subscription'>,
  run: (input: I) => Stream.Stream<O, E>,
): FakeOperationHandler => ({
  operation: operation.id,
  invoke: () => Effect.fail(notAnswered(operation.id)),
  stream: input =>
    Stream.unwrap(Effect.map(decodeJson(operation.input)(input).pipe(Effect.orDie), run)).pipe(
      Stream.mapEffect(element => encodeJson(operation.output)(element).pipe(Effect.orDie)),
      Stream.catch(error => Stream.unwrap(Effect.map(toWireFailure(operation, error), Stream.fail))),
    ),
})

const fromWireFailure = <E>(operation: ErrorContract<E>, failure: WireFailure): Effect.Effect<never, E | ClientError> => {
  if (failure._tag !== 'OperationError') {
    return Effect.fail(failure)
  }
  return operation.error === undefined
    ? Effect.die(new Error(`Fake kernel client: ${operation.id} declares no error, yet it failed`))
    : Effect.flatMap(decodeJson(operation.error)(failure.encoded).pipe(Effect.orDie), Effect.fail)
}

// SAFETY: views only read the tag and message of a fake transport refusal; the rest of the real class is absent on purpose.
const wireFailureToClientError = (error: WireFailure): ClientError =>
  error._tag === 'OperationError' ? ({ _tag: 'OperationDenied', message: 'Fake kernel client: the operation failed' } as unknown as ClientError) : error

export const makeFakeKernelClient = (handlers: ReadonlyArray<FakeOperationHandler>): FakeKernelClient => {
  const calls: Array<FakeKernelCall> = []
  const byOperation = new Map(handlers.map(handler => [handler.operation, handler]))

  const client: TransportClient = {
    participant: { id: 'local', kind: 'human' },
    generations: Stream.empty,
    status: Stream.make('connected'),
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
    invoke: (operation, input) =>
      Effect.gen(function* () {
        const sent = yield* encodeJson(operation.input)(input).pipe(Effect.orDie)
        calls.push({ operation: operation.id, input: sent })
        const handler = byOperation.get(operation.id)
        if (handler === undefined) {
          return yield* Effect.fail(notAnswered(operation.id))
        }
        const answer = yield* handler.invoke(sent).pipe(Effect.catch(error => fromWireFailure(operation, error)))
        return yield* decodeJson(operation.output)(answer).pipe(Effect.orDie)
      }),
    invokeById: (operation, input) =>
      Effect.gen(function* () {
        calls.push({ operation, input })
        const handler = byOperation.get(operation)
        if (handler === undefined) {
          return yield* Effect.fail(notAnswered(operation))
        }
        return yield* handler.invoke(input).pipe(
          Effect.flatMap(value => Schema.decodeUnknownEffect(Schema.Json)(value).pipe(Effect.orDie)),
          Effect.mapError(wireFailureToClientError),
        )
      }),
    stream: <I, O, E>(operation: OperationDef<I, O, E, 'stream' | 'subscription'>, input: I, options?: StreamOptions): Stream.Stream<O, E | ClientError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const sent = yield* encodeJson(operation.input)(input).pipe(Effect.orDie)

          calls.push({ operation: operation.id, input: sent, ...(options?.replay === undefined ? null : { replay: options.replay }) })
          const handler = byOperation.get(operation.id)
          return handler === undefined
            ? Stream.fail<E | ClientError>(notAnswered(operation.id))
            : handler.stream(sent).pipe(
                Stream.catch(error => Stream.unwrap(Effect.map(Effect.flip(fromWireFailure(operation, error)), Stream.fail))),
                Stream.mapEffect(element => decodeJson(operation.output)(element).pipe(Effect.orDie)),
              )
        }),
      ),
  }

  return { layer: Layer.succeed(KernelClient, client), calls: () => [...calls] }
}
