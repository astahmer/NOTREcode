import { Option, Schema } from 'effect'

/**
 * What may be sent to `notre serve` again after a connection failed, shared by the two pipes an agent CLI reaches it
 * through (`forward.ts` on stdio, `forward-http.ts` over HTTP). A request that never reached a server is always sent again. One
 * that did, and lost its answer, is sent again only when running it twice changes nothing.
 */

/** How a dial fails before one byte of the request left: nothing on the other side can have run it. */
const unreachable = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'])

const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.optional(Schema.String),
    errors: Schema.optional(Schema.Array(Schema.Unknown)),
    reason: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Unknown),
  }),
)

const RpcId = Schema.Union([Schema.String, Schema.Number, Schema.Null])
export type RpcId = typeof RpcId.Type

const RpcMessage = Schema.Struct({
  id: Schema.optionalKey(RpcId),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  result: Schema.optionalKey(Schema.Json),
})
export type RpcMessage = typeof RpcMessage.Type

/** One JSON-RPC message; `None` for a batch or for anything else. */
export const decodeRpc = Schema.decodeUnknownOption(Schema.fromJsonString(RpcMessage))

/** The requests that only read or only open a session. Anything not named here counts as one that changes something. */
const repeatable = new Set([
  'initialize',
  'server/discover',
  'ping',
  'tools/list',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'completion/complete',
  'logging/setLevel',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/roots/list_changed',
])

const decodeListed = Schema.decodeUnknownOption(
  Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({ name: Schema.String, annotations: Schema.optionalKey(Schema.Struct({ readOnlyHint: Schema.optionalKey(Schema.Boolean) })) }),
    ),
  }),
)

/** Which tools only read, as the `tools/list` answers that passed by named them (`readOnlyHint`). */
export class ReadOnlyTools {
  readonly #names = new Set<string>()

  /** Reads one answer; one that lists no tools changes nothing. */
  learn(message: RpcMessage): void {
    const listed = decodeListed(message.result)
    if (Option.isNone(listed)) return
    for (const tool of listed.value.tools)
      if (tool.annotations?.readOnlyHint === true) this.#names.add(tool.name)
      else this.#names.delete(tool.name)
  }

  /** Whether a request whose answer was lost may be sent once more. */
  mayResend(message: RpcMessage): boolean {
    if (message.method === undefined) return false
    if (message.method !== 'tools/call') return repeatable.has(message.method)
    const name = message.params?.name
    return typeof name === 'string' && this.#names.has(name)
  }
}

/** One request that may still be waiting for a server. */
export interface HeldRequest {
  readonly id: RpcId
  withdrawn: boolean
}

const decodeCancelled = Schema.decodeUnknownOption(Schema.Struct({ requestId: RpcId }))

/**
 * The requests a pipe holds, so that one its client cancelled while it waited is not sent to the next server: the
 * client has given it up and may have made the call again. One a server already took is that server's to cancel.
 */
export class HeldRequests {
  readonly #held = new Set<HeldRequest>()

  hold(message: RpcMessage): HeldRequest {
    const held = { id: message.id ?? null, withdrawn: false }
    if (message.id !== undefined) this.#held.add(held)
    return held
  }

  release(held: HeldRequest): void {
    this.#held.delete(held)
  }

  /** Reads one message; one that is not a `notifications/cancelled` changes nothing. */
  heed(message: RpcMessage): void {
    if (message.method !== 'notifications/cancelled') return
    const cancelled = decodeCancelled(message.params)
    if (Option.isNone(cancelled)) return
    for (const held of this.#held) if (held.id === cancelled.value.requestId) held.withdrawn = true
  }
}

/** A tool result only the pipe can give, in the protocol's own shape so the model reads it instead of a transport error. */
const toolNotice = (id: RpcId, text: string) =>
  JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true, resultType: 'complete' } })

/** What became of a request that got no answer, and what its caller is told. */
export class Unanswered {
  /** Whether this failure, or what caused it, says that no server took the connection. */
  static neverArrived(error: unknown): boolean {
    return Option.exists(decodeFailure(error), ({ code, errors = [], reason, cause }) => {
      if (code !== undefined) return unreachable.has(code)
      if (errors.length > 0) return errors.every(Unanswered.neverArrived)
      return Unanswered.neverArrived(reason) || Unanswered.neverArrived(cause)
    })
  }

  /** The call was delivered and its answer was lost: only the caller can find out whether it ran. */
  static lost(id: RpcId): string {
    return toolNotice(
      id,
      'notre serve stopped while this call was running, so its answer is lost. It may or may not have taken effect. It was not sent again: check whether it did, then call it again only if it did not.',
    )
  }

  /** The call ran and was answered, but the answer is larger than the pipe carries. */
  static tooLarge(id: RpcId, limit: string): string {
    return toolNotice(
      id,
      `This call ran, but its answer is larger than ${limit}, the most an MCP answer may carry, so it was not passed on. Narrow the call before calling it again: a filter, a lower limit or the next page through its cursor. A call that changes something already took effect.`,
    )
  }

  /**
   * The call reached no server in the time it could wait. `stopped` is the pid the home's record still names when that
   * process no longer runs: a server that died left it, and none recorded itself since.
   */
  static neverSent(id: RpcId, waited: string, stopped?: number): string {
    return toolNotice(id, `${Unanswered.noServer(waited, stopped)}, so this call was never sent and changed nothing. ${Unanswered.next(stopped)}`)
  }

  /** Why nothing took a request, in the words both a tool call and any other request get. */
  static noServer(waited: string, stopped: number | undefined): string {
    return stopped === undefined
      ? `notre serve did not answer for ${waited}`
      : `notre serve (pid ${String(stopped)}) is no longer running, and no server recorded itself in the ${waited} this waited`
  }

  /** What the caller does next. */
  static next(stopped: number | undefined): string {
    return stopped === undefined
      ? 'It is probably restarting: call it again in a minute. If it keeps failing, start it with `notre serve`.'
      : 'Start it with `notre serve`, then call it again. If one is starting already, call it again in a minute.'
  }
}
