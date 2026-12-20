import type { OperationDef, UnaryKind } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import type { KernelClient } from './client.ts'

type Client = typeof KernelClient.Service

/**
 * One call on the machine a new thread starts on: this server for `''`, else the paired server of that name through
 * `web.serverInvoke`, which keeps the token on this server and lets through only what the new-thread page asks there.
 * `readOnly` vouches that a call on this server is a read: shared with the page's other readers, and no write that
 * marks their answers stale.
 */
const call = (
  client: Client,
  request: { readonly host: string; readonly operation: string; readonly input: Schema.Json; readonly readOnly?: boolean },
): Effect.Effect<Schema.Json, unknown> =>
  request.host === ''
    ? client.invokeById(request.operation, request.input, request.readOnly === true ? { readOnly: true } : undefined)
    : client.invokeById('web.serverInvoke', { server: request.host, operation: request.operation, input: request.input })

/** The same, typed by the operation's contract: the paired server's answer is decoded with the contract's output. */
const typed = <I extends Schema.Json, O, E>(
  client: Client,
  host: string,
  operation: OperationDef<I, O, E, UnaryKind>,
  input: NoInfer<I>,
): Effect.Effect<O, unknown> =>
  host === ''
    ? client.invoke(operation, input)
    : call(client, { host, operation: operation.id, input }).pipe(Effect.flatMap(answer => Schema.decodeUnknownEffect(operation.output)(answer)))

export const HostCall = { call, typed } as const
