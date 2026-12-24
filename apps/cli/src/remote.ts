/* oxlint-disable antislop/no-export-bag -- this module is the one remote-call seam: `ServerCalls` groups the HTTP and socket
   surface, but `serverTarget` and `thinServerTarget` are the pre-boot target resolution `../caller.ts`, the contributed
   runtime and the tests import by name, both from the booted runtime and from the thin path's dynamic import. */
import { WireError } from '@notrecode/kernel/errors'
import { type OperationDef, type StreamKind, type UnaryKind } from '@notrecode/kernel/operation'
import type { NotrecodeConfig } from '@notrecode/runtime/config'
import { layerEnvSecrets, type SecretNotFound, Secrets, type SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { ServerAddress } from '@notrecode/runtime-contracts/servers'
import type { CallerShape as Caller } from '@notrecode/cli-plugin'
import type { Connection } from '@notrecode/sdk/client'
import type { ClientInfo } from '@notrecode/transport/client'
import { Config, Effect, type FileSystem, Option, type Path, Redacted, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Socket } from 'effect/socket'
import { diskConfig } from './disk-config.ts'
import { cliErrors, type CliFailure } from './errors.ts'
import { projectPath } from './project.ts'
import { serversOf } from './servers-config.ts'
import { invokeServer, ServerHttp, type ServerTarget } from './server-call.ts'
import { served } from './served.ts'
import { version } from './version.ts'

const localHost = (host: string) => (host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host)

/** The first of these environment variables that is set: a login shell exports `USER` or `USERNAME`, not both. */
const firstSet = (names: ReadonlyArray<string>) =>
  Effect.forEach(names, name => Config.option(Config.String(name)).pipe(Effect.orElseSucceed((): Option.Option<string> => Option.none()))).pipe(
    Effect.map(Option.firstSomeOf),
  )

/**
 * The machine's name as the shell prints it: `uname -n`, since a hostname is what labels a session for its owner and
 * `node:os` is not importable here. Spawned only for a remote call, and omitted when there is no `uname` or it stays
 * silent past a second: a command that cannot name its machine still reaches the server.
 */
const machineName = Effect.scoped(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make('uname', ['-n'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' }))
    const first = yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead, Effect.timeoutOption('1 second'))

    return Option.flatMap(Option.flatten(first), line => (line.trim() === '' ? Option.none<string>() : Option.some(line.trim())))
  }),
).pipe(Effect.orElseSucceed((): Option.Option<string> => Option.none()))

/** What this CLI tells a server it is: its kind, its name, its version, and who and where it runs when the machine says. */
const clientIdentity = Effect.gen(function* () {
  const user = yield* firstSet(['USER', 'USERNAME'])
  const platform = yield* Config.option(Config.String('OSTYPE')).pipe(Effect.orElseSucceed((): Option.Option<string> => Option.none()))
  const host = yield* machineName

  let identity: ClientInfo = { kind: 'cli', name: 'notre', version }
  if (Option.isSome(user)) identity = { ...identity, user: user.value }
  if (Option.isSome(host)) identity = { ...identity, host: host.value }
  if (Option.isSome(platform)) identity = { ...identity, platform: platform.value }
  return identity
})

/**
 * One server the CLI reaches: `--remote-url` when given (a `notre serve --port 0` address), a server `notre servers add`
 * paired (`--server`), the address this home's running `notre serve` recorded, else `server.host:server.port` from config.
 * The token is the addressed server's: the first `server.tokens` entry for the installation's own address, the paired
 * entry's secret for a named server, resolved on this machine; it never leaves it.
 */
export const serverTarget = (options: {
  readonly url?: string | undefined
  readonly server?: string | undefined
  readonly config: NotrecodeConfig
}): Effect.Effect<ServerTarget, CliFailure, Secrets | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const secrets = yield* Secrets
    return yield* targetFrom({ url: options.url, server: options.server, config: options.config, secrets })
  }).pipe(Effect.mapError(error => (cliErrors.isCliFailure(error) ? error : cliErrors.renderError(error))))

/**
 * The address this home's running `notre serve` recorded at `<home>/servers/served.json`, or `None` when it recorded none,
 * its pid is gone or its port is closed — the check `served` already makes. A busy server is waited for, and one that stays
 * silent fails the call (`server.busyWaitMs`). The read carries its own platform layer (`NodeServices`): the record is a file on the host that runs `notre serve`, and one caller has no platform to lend — a
 * contributed command's server service (`ServerShape.invoke`) must require no service at all. The import is on demand,
 * like the SDK client's below, so a command that never asks where a server listens loads nothing extra.
 */
const recordedOrigin = (home: string): Effect.Effect<Option.Option<string>, CliFailure> =>
  Effect.promise(() => import('@effect/platform-node/NodeServices')).pipe(Effect.flatMap(node => served.liveOrigin(home).pipe(Effect.provide(node.layer))))

/** The address and the token for one target, from a configuration and a secret store the caller already holds. */
const targetFrom = Effect.fn('target from')(function* (options: {
  readonly url?: string | undefined
  readonly server?: string | undefined
  readonly config: NotrecodeConfig
  readonly secrets: SecretsShape
}): Effect.fn.Return<ServerTarget, CliFailure | SecretNotFound, ChildProcessSpawner.ChildProcessSpawner> {
  const config = options.config
  if (options.server !== undefined && options.url !== undefined)
    return yield* Effect.fail(
      cliErrors.failure(
        '--server and --remote-url name two different servers',
        'Pass one: `--server <name>` for a server `notre servers add` paired, or `--remote-url <url>` for an address you know.',
        'invalid_value',
      ),
    )
  if (options.server !== undefined) {
    const paired = (yield* serversOf(config)).find(entry => entry.name === options.server)
    if (paired === undefined) {
      const names = (yield* serversOf(config)).map(entry => entry.name)
      return yield* Effect.fail(
        cliErrors.failure(
          `no server is named ${options.server}`,
          names.length === 0
            ? 'Pair one first: run `notre web login` on the server, then `notre servers add <name> <url> --code <code>` here.'
            : `Pair it with \`notre servers add ${options.server} <url> --code <code>\`, or use one of: ${names.join(', ')}.`,
          'not_found',
        ),
      )
    }
    const token = yield* options.secrets.resolve(paired.token)
    return {
      url: paired.url.replace(/\/$/, ''),
      token: Redacted.value(token),
      server: paired.name,
      client: yield* clientIdentity,
      addressFrom: 'flag',
      home: config.home,
    }
  }
  const first = config.server.tokens[0]
  if (first === undefined) {
    // The address may be one this installation already paired: `--remote-url` is what `--help` documents for a
    // `notre serve --port 0`, and telling that reader to hand-edit `server.tokens` is the one thing not to do. The
    // pairing's token stays `--server`'s to use, so this names that flag rather than reading the secret here.
    const named = options.url
    const paired = named === undefined ? undefined : (yield* serversOf(config)).find(entry => ServerAddress.same(entry.url, named))
    return yield* Effect.fail(
      cliErrors.failure(
        'this installation has no server token, so a local command cannot reach its server',
        paired === undefined
          ? 'Add a token with `notre config edit` (server.tokens) and export the secret it references, or run `notre serve` on a loopback bind: it mints secret:SERVER_OWNER itself. A remote server can be paired with `notre servers add` instead.'
          : `That address is the server \`${paired.name}\` this installation paired: pass \`--server ${paired.name}\`, which carries its token. Pair another with \`notre servers add <name> <url> --code <code>\`.`,
      ),
    )
  }
  // A `notre serve --port 0` binds a port nobody could have configured, and records it in `<home>/servers/served.json`:
  // that record is this home's real address, and the configured one reaches whatever else listens there (on a shared
  // host, another installation's server). `liveOrigin` also refuses a record whose pid died or whose port
  // is closed, so a stale record never wins over config. An explicit `--remote-url` always wins over both.
  const token = yield* options.secrets.resolve(first.token)
  const recorded = options.url === undefined ? yield* recordedOrigin(config.home) : Option.none<string>()

  const url = options.url ?? Option.getOrElse(recorded, () => `http://${localHost(config.server.host)}:${config.server.port}`)
  return {
    url: url.replace(/\/$/, ''),
    token: Redacted.value(token),
    client: yield* clientIdentity,
    addressFrom: options.url !== undefined ? 'flag' : Option.isSome(recorded) ? 'recorded' : 'config',
    home: config.home,
  }
})

/**
 * `serverTarget` without a runtime: the configuration the files on disk hold and a secret store over the environment and
 * `<home>/secrets`. `None` when that is not enough — the token lives only in a backend store (keychain, 1Password),
 * which only a booted runtime reaches, or the configuration cannot be read — so the caller boots and gets the same
 * answer or the same error it always did. A failure that names the fix (`--server` and `--remote-url` together, an
 * unknown server name, no token at all) is final either way and fails here.
 */
export const thinServerTarget = (options: {
  readonly url?: string | undefined
  readonly server?: string | undefined
}): Effect.Effect<Option.Option<ServerTarget>, CliFailure, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const disk = yield* diskConfig({ project: yield* projectPath })
    const secrets = yield* Effect.service(Secrets).pipe(Effect.provide(layerEnvSecrets({ mapping: disk.config.secrets, homeSecrets: `${disk.home}/secrets` })))

    return Option.some(yield* targetFrom({ url: options.url, server: options.server, config: disk.config, secrets }))
  }).pipe(Effect.catch(error => (cliErrors.isCliFailure(error) ? Effect.fail(error) : Effect.succeed(Option.none<ServerTarget>()))))

/** The operation's input encoded to JSON (its Schema validates it, naming the field and the fix), then its output decoded. */
const exchange = <I, O, E>(target: ServerTarget, operation: OperationDef<I, O, E, UnaryKind>, input: I): Effect.Effect<O, WireError | CliFailure> =>
  Schema.encodeUnknownEffect(Schema.toCodecJson(operation.input))(input).pipe(
    Effect.mapError(error =>
      cliErrors.failure(
        `${operation.id} input is not valid: ${error.message}`,
        `Check the value against \`notre ops describe ${operation.id}\`.`,
        'invalid_value',
      ),
    ),
    Effect.flatMap(body => ServerHttp.toJson(operation.id, body)),
    Effect.flatMap(body => ServerHttp.post(target, operation.id, body)),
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
  )

/** The operation's own error when the wire carries it (`OperationFailed`), else the failure a command prints. */
const typedFailure = <E>(operation: { readonly error?: Schema.Codec<E, unknown> }, error: WireError | CliFailure): CliFailure | E => {
  if (!Schema.is(WireError)(error)) return error
  if (error._tag !== 'OperationFailed' || operation.error === undefined) return cliErrors.renderCommandError(error)
  return Option.getOrElse(Schema.decodeUnknownOption(Schema.toCodecJson(operation.error))(error.error), () => cliErrors.renderCommandError(error))
}

/**
 * The installation's HTTP surface, grouped so this module keeps two callable exports (`serverTarget`, `thinServerTarget`); one
 * untyped call is `invokeServer` in `./server-call.ts`.
 * `wire` and `rendered` take the operation contract, so the input Schema validates a typed value before it crosses.
 */
export class ServerCalls {
  /** A server behind a `Caller`: one `POST /invoke/<id>` per call and the WebSocket transport per stream, no runtime. */
  static readonly caller = (server: ServerTarget): Caller => ({
    remote: true,
    invoke: (operation, input) => ServerCalls.rendered(server, operation, input),
    invokeTyped: (operation, input) => ServerCalls.wire(server, operation, input).pipe(Effect.mapError(error => typedFailure(operation, error))),
    invokeEncoded: (operationId, input) =>
      invokeServer(server, { id: operationId, output: Schema.Unknown }, input, { renderError: cliErrors.renderWireError }).pipe(
        Effect.flatMap(output => Schema.decodeUnknownEffect(Schema.Json)(output)),
        Effect.mapError(cliErrors.renderError),
      ),
    stream: (operation, input) => ServerCalls.stream(server, operation, input),
    streamEncoded: (operationId, input) => ServerCalls.streamEncoded(server, operationId, input),
  })

  /** One call with wire failures kept: a command that reads the operation's own error needs it. */
  static readonly wire = exchange

  /** `wire` with the failure rendered the way a command prints it. */
  static readonly rendered = <I, O, E>(target: ServerTarget, operation: OperationDef<I, O, E, UnaryKind>, input: I): Effect.Effect<O, CliFailure> =>
    exchange(target, operation, input).pipe(Effect.mapError(renderedFailure))

  /** One stream over the server's WebSocket transport, its elements decoded with the operation's Schema. */
  static readonly stream = <I, O, E>(target: ServerTarget, operation: OperationDef<I, O, E, StreamKind>, input: I): Stream.Stream<O, CliFailure> =>
    overSocket(target, connection => connection.stream(operation, input))

  /** A stream by operation id with a JSON input, answering encoded elements (`ops watch`), like `invokeServer` (`./server-call.ts`) for a call. */
  static readonly streamEncoded = (target: ServerTarget, operationId: string, input: Schema.Json): Stream.Stream<unknown, CliFailure> =>
    overSocket(target, connection => connection.streamEncoded(operationId, input))

  /** `http(s)://` is the address `notre serve` prints; its WebSocket listens on the same one as `ws(s)://`. */
  static readonly webSocketUrl = (url: string) => url.replace(/^http(s?):\/\//u, 'ws$1://')
}

/**
 * Opens the server's WebSocket transport (the one `notre tui --url` drives) for one stream. The socket lives exactly as long
 * as the stream: it closes when the stream ends, fails or is interrupted (Ctrl-C), and closing it cancels the stream on
 * the server. The SDK client is imported here, so a local command never loads it.
 */
const overSocket = <A>(target: ServerTarget, open: (connection: Connection) => Stream.Stream<A, unknown>): Stream.Stream<A, CliFailure> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const sdk = yield* Effect.promise(() => import('@notrecode/sdk/client'))
      const connection = yield* sdk
        .remoteConnection(ServerCalls.webSocketUrl(target.url), { token: target.token, client: target.client })
        .pipe(Effect.mapError(error => (error._tag === 'Disconnected' ? ServerHttp.unreachable(target)(error) : cliErrors.renderError(error))))

      return open(connection)
    }).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal)),
  ).pipe(Stream.mapError(cliErrors.renderError))

/** The failure a command prints: a wire error rendered the way the command's own wording would, or the CLI failure as is. */
const renderedFailure = (error: WireError | CliFailure): CliFailure => (Schema.is(WireError)(error) ? cliErrors.renderCommandError(error) : error)
