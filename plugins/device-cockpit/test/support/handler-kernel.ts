import type { Invocation } from '@notrecode/kernel/invocation'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import type { OperationDef } from '@notrecode/kernel/operation'
import { Effect, Schema, Stream } from 'effect'
import { KernelClient } from '@notrecode/web-plugin/client'
import type { ClientError } from '@notrecode/transport/client'
import type { PageHandlerEntry } from '../../src/server/page-handler.ts'
import { answerOperation, makeFakeKernelClient, streamOperation } from './views/testing/fake-kernel-client.ts'
import type { FakeKernelClient } from './views/testing/fake-kernel-client.ts'

export const kernelForEntries = (entries: ReadonlyArray<PageHandlerEntry>): FakeKernelClient =>
  makeFakeKernelClient(
    entries.map(entry => {
      if (entry.kind === 'unary') {
        // SAFETY: the entry carries a query or mutation operation whose input is JSON; the fake kernel only compares its id and passes raw input through.
        return answerOperation(entry.operation as OperationDef<Schema.Json, unknown, unknown, 'query' | 'mutation'>, input => entry.invoke(input))
      }
      // SAFETY: the entry carries a stream or subscription operation whose input is JSON; the fake kernel only compares its id and passes raw input through.
      return streamOperation(entry.operation as OperationDef<Schema.Json, unknown, unknown, 'stream' | 'subscription'>, input => entry.stream(input))
    }),
  )

export const invokeAs = <I, O, E>(
  kernel: FakeKernelClient,
  invocation: Invocation,
  operation: OperationDef<I, O, E, 'query' | 'mutation'>,
  input: NoInfer<I>,
): Effect.Effect<O, E | ClientError> =>
  withInvocation(invocation)(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return yield* client.invoke(operation, input)
    }),
  ).pipe(Effect.provide(kernel.layer))

export const streamAs = <I, O, E>(
  kernel: FakeKernelClient,
  invocation: Invocation,
  operation: OperationDef<I, O, E, 'stream' | 'subscription'>,
  input: NoInfer<I>,
): Stream.Stream<O, E | ClientError> =>
  Stream.unwrap(
    withInvocation(invocation)(
      Effect.gen(function* () {
        const client = yield* KernelClient

        return client.stream(operation, input)
      }),
    ).pipe(Effect.provide(kernel.layer)),
  ).pipe(Stream.provideService(CurrentInvocation, invocation))
