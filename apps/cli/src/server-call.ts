import { WireError } from '@notrecode/kernel/errors'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { ClientInfo } from '@notrecode/transport/client'
import { Effect, Option, Schema } from 'effect'
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { cliErrors, type CliFailure } from './errors.ts'

/**
 * One call over a server's HTTP surface, and nothing that finds the server: a target that already carries its address
 * and token (a shared daemon's slot, a thin client's attachment) needs no configuration, secret store or runtime to make
 * it, so this module imports none of them. `./remote.ts` resolves the installation's own server and calls through here.
 */

/** Where a local CLI command reaches the installation's running `notre serve`, and the token it authenticates with. */
export interface ServerTarget {
  readonly url: string
  readonly token: string
  /**
   * The name `notre servers add` paired it under, when a pairing resolved the address: the server is another machine, so
   * a failure names the pairing the reader can repair rather than "the installation's server".
   */
  readonly server?: string
  /**
   * What this command tells the server it is, sent with every call and every stream. Self-reported and untrusted: it
   * labels the session in the server's client list, it grants nothing.
   */
  readonly client: ClientInfo
  /**
   * Where `url` came from: a flag the caller passed, the address this home's running `notre serve` recorded, or the
   * configured `server.host:server.port`. A failure names the source, so a reader knows whether to start the server,
   * pass the printed address, or look at another installation entirely. Absent on a target a thin client already holds.
   */
  readonly addressFrom?: 'flag' | 'recorded' | 'config' | undefined
  /**
   * The installation home that resolution read, named by the `config` failure so the reader knows whose record was
   * checked. Set whenever `addressFrom` is.
   */
  readonly home?: string | undefined
}

const decodeWireError = Schema.decodeUnknownOption(WireError)

/** The `x-notrecode-client` header: the same struct as `Hello.client`, encoded as JSON. */
const encodeClient = Schema.encodeSync(Schema.fromJsonString(ClientInfo))

/**
 * The one failure a caller meets before any operation runs. A server this installation runs is started here; a paired
 * one is another machine, so its name and the pairing commands that repair it are the only useful next step (QA remote
 * 2026-12-01: the paired case said "the installation's server … or pass --url", a flag no command takes). An address
 * that came from `server.host:server.port` says so: on a fleet host another installation's server may answer there, and
 * the fix is the address a `notre serve --port 0` printed, not a setting this reader never chose.
 */
const unreachable = (target: ServerTarget) => (error: { readonly message: string }) => {
  if (target.server !== undefined)
    return cliErrors.failure(
      `could not reach the paired server ${target.server} at ${target.url}: ${error.message}`,
      `Check that \`notre serve\` is running there and still bound to that address: \`notre servers list\` shows every pairing, and \`notre servers add ${target.server} <url> --replace\` points this one at a new address once its \`notre web login\` prints a code. This machine cannot start it.`,
      'server_unreachable',
    )
  if (target.addressFrom === 'config')
    return cliErrors.failure(
      `could not reach the installation's server at ${target.url} (server.host:server.port; no running notre serve of ${target.home ?? 'this installation'} recorded another address): ${error.message}`,
      'Start it with `notre serve`, or pass the address a `notre serve --port 0` printed with --remote-url <address> (--server <name> for a paired one).',
      'server_unreachable',
    )
  return cliErrors.failure(
    `could not reach the installation's server at ${target.url}: ${error.message}`,
    'Start it with `notre serve` on that address (config server.host/server.port).',
    'server_unreachable',
  )
}

/** The input as the transport sends it: canonical JSON, whatever the operation's input codec encodes to. */
const toJson = (operationId: string, value: unknown): Effect.Effect<Schema.Json, CliFailure> =>
  Schema.decodeUnknownEffect(Schema.Json)(value).pipe(
    Effect.mapError(error =>
      cliErrors.failure(
        `${operationId} input is not JSON: ${error.message}`,
        `Check the value against \`notre ops describe ${operationId}\`.`,
        'invalid_value',
      ),
    ),
  )

/**
 * `POST /invoke/<id>` on the target's address, keeping its query: a shared daemon scopes its runtime with `?project=`, so
 * the project must survive the path join instead of landing after the operation id.
 */
const invokeAddress = (target: ServerTarget, operationId: string) => {
  const address = new URL(target.url)
  address.pathname = `${address.pathname.replace(/\/+$/u, '')}/invoke/${operationId}`
  return address.toString()
}

/** One `POST /invoke/<id>` with an already-encoded body: a non-200 answer fails with the wire error. */
const post = (target: ServerTarget, operationId: string, input: Schema.Json): Effect.Effect<Schema.Json, WireError | CliFailure> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(invokeAddress(target, operationId)).pipe(
      HttpClientRequest.setHeader('authorization', `Bearer ${target.token}`),
      HttpClientRequest.setHeader('x-notrecode-client', encodeClient(target.client)),
      HttpClientRequest.bodyJsonUnsafe(input),
    )
    const response = yield* client.execute(request).pipe(Effect.mapError(unreachable(target)))
    const body = yield* response.json.pipe(Effect.mapError(unreachable(target)))
    if (response.status === 200) return body
    const wire = decodeWireError(body)
    if (Option.isSome(wire)) return yield* Effect.fail(wire.value)
    return yield* Effect.fail(
      cliErrors.failure(
        `${operationId} failed with HTTP ${response.status}: ${JSON.stringify(body).slice(0, 300)}`,
        'The server and this command must run the same version; restart `notre serve` and retry.',
      ),
    )
  }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp))

/** The pieces `./remote.ts` builds its typed calls and its WebSocket streams from. */
export class ServerHttp {
  static readonly unreachable = unreachable
  static readonly toJson = toJson
  static readonly post = post
}

/**
 * One unary call over the transport's HTTP surface, with a failure rendered the way a command prints it: a command
 * names what failed, not the operation it called (`ThreadNotFound (thread nope)`), and the local call paths render the
 * same way, so one command reads the same whether it ran here or on the server.
 */
export const invokeServer = <O, I>(
  target: ServerTarget,
  operation: Pick<AnyOperation, 'id'> & { readonly output: Schema.Codec<O, unknown> },
  input: I,
  /**
   * How a wire failure renders. A generated command or a caller-less handler names what failed without the operation id
   * (`ThreadNotFound (thread nope)`); `ops run` and `notre tool` keep the id they were told to call (`renderWireError`),
   * exactly as their local call does.
   */
  options: { readonly renderError?: (error: WireError) => CliFailure } = {},
): Effect.Effect<O, CliFailure> =>
  toJson(operation.id, input).pipe(
    Effect.flatMap(body => post(target, operation.id, body)),
    Effect.flatMap(body =>
      Schema.decodeUnknownEffect(Schema.toCodecJson(operation.output))(body).pipe(
        Effect.mapError(error =>
          cliErrors.failure(
            `${operation.id} answered a value this CLI cannot decode: ${error.message}`,
            'The server and this command must run the same version; restart `notre serve` and retry.',
          ),
        ),
      ),
    ),
    Effect.mapError(error => (Schema.is(WireError)(error) ? (options.renderError ?? cliErrors.renderCommandError)(error) : error)),
  )
