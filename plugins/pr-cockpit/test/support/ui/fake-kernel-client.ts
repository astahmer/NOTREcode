import { OperationDenied } from '@notrecode/kernel/errors'
import type { OperationDef } from '@notrecode/kernel/operation'
import type { ClientError, StreamOptions, TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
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

const notAnswered = (operation: string): ClientError =>
  new OperationDenied({ operationId: operation, reason: `Fake kernel client answers no ${operation}`, by: 'fake' })

const encodeJson = <A, I>(schema: Schema.Codec<A, I>) => Schema.encodeEffect(Schema.toCodecJson(schema))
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

export const makeFakeKernelClient = (handlers: ReadonlyArray<FakeOperationHandler>): FakeKernelClient => {
  const calls: Array<FakeKernelCall> = []
  const byOperation = new Map(handlers.map(handler => [handler.operation, handler]))

  const client: TransportClient = {
    participant: { id: 'local', kind: 'human' },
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
    invokeById: operation => Effect.fail(notAnswered(operation)),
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
    generations: Stream.empty,
    status: Stream.make('connected'),
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(1),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  }

  return { layer: Layer.succeed(KernelClient, client), calls: () => [...calls] }
}
