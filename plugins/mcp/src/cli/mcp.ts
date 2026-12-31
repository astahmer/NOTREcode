import {
  Caller,
  type CliPreparation,
  CliSettings,
  cliKernel,
  defineCliCommand,
  failure,
  LiveServe,
  Output,
  projectPath,
  render,
  type ServeConnection,
} from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { titleProcess } from '@notrecode/host'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Config, Deferred, Effect, Layer, Option, Redacted, Schema, Stdio, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ToolCatalog } from '../catalog.ts'
import { mcpServersAdd, mcpServersSignIn, mcpServersSignInComplete, type ServerConfig } from '../contracts/servers.ts'
import { toolsIds } from '../contracts/tools.ts'

const repeated = (description: string) => Schema.optionalKey(Schema.Array(Schema.String).annotate({ description }))

/**
 * The one `--expose` mistake a client cannot see: a pattern that selects nothing still starts a server, which answers and
 * serves a smaller catalog. Each distinct pattern is named once on stderr, before the first JSON-RPC message goes out, so
 * stdout stays the protocol. The ids compared come from every loaded unary operation, never the served selection: a
 * pattern whose ids `--exclude` removes is a deliberate choice, not a typo.
 */
const warnUnmatchedExposes = Effect.fn('warn unmatched exposes')(function* (kernel: KernelShape, patterns: ReadonlyArray<string>) {
  const out = yield* Output
  const loaded = (yield* kernel.invoke(toolsIds, { scope: 'all' })).operations
  for (const pattern of new Set(patterns))
    if (!loaded.some(id => ToolCatalog.matchesToolPattern(pattern, id)))
      yield* out.status(`warning: --expose ${pattern} matches no loaded tool; use notre ops list to check the id.`)
})

/** The NOTRE_THREAD_ID an agent CLI's turn (agent-runtimes) spawns this server with, like every shell command of a turn. */
const turnThread = Config.option(Config.String('NOTRE_THREAD_ID')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
/** The agent of that turn (`agent:<id>`), as the runtime that spawned this server names it. */
const turnAgent = Config.option(Config.String('NOTRE_AGENT_ID')).pipe(
  Effect.orElseSucceed(() => Option.none<string>()),
  Effect.map(agent => (Option.isSome(agent) ? { agent: agent.value } : {})),
)
/** The agent preset of that turn, as the runtime that spawned this server names it. */
const turnPreset = Config.option(Config.String('NOTRE_PRESET_ID')).pipe(
  Effect.orElseSucceed(() => Option.none<string>()),
  Effect.map(preset => (Option.isSome(preset) ? { preset: preset.value } : {})),
)

/**
 * The running `notre serve` this command pipes its client to, and how to find it again after it moved. `undefined` while
 * the serve that holds the home restarts and answers nowhere yet.
 */
interface Forwarding {
  readonly connection: ServeConnection | undefined
  readonly reconnect: LiveServe['Service']['connection']
}

const forward = Effect.fn('mcp serve forward')(function* (options: {
  readonly forwarding: Forwarding
  readonly include: ReadonlyArray<string>
  readonly exclude: ReadonlyArray<string>
  readonly core: ReadonlyArray<string>
  readonly only: ReadonlyArray<string>
}) {
  const stdio = yield* Stdio.Stdio
  const project = yield* projectPath
  const thread = yield* turnThread
  const { forwardStdio, httpPost } = yield* Effect.promise(() => import('../forward.ts'))
  const client = yield* HttpClient.HttpClient
  return yield* forwardStdio({
    connection: options.forwarding.connection,
    reconnect: options.forwarding.reconnect,
    wait: '60 seconds',
    claim: {
      scope: Option.match(thread, { onNone: () => ({ project }), onSome: id => ({ project, thread: id }) }),
      ...(yield* turnAgent),
      ...(yield* turnPreset),
      ...(options.include.length === 0 ? {} : { include: options.include }),
      ...(options.exclude.length === 0 ? {} : { exclude: options.exclude }),
      ...(options.core.length === 0 ? {} : { core: options.core }),
      ...(options.only.length === 0 ? {} : { only: options.only }),
    },
    post: httpPost(client),
    input: stdio.stdin.pipe(Stream.decodeText(), Stream.splitLines),
    output: stdio.stdout(),
  })
}, Effect.provide(FetchHttpClient.layer))

/**
 * How the serve answers MCP on `/mcp` with this token. A serve that predates the endpoint or has it off
 * (`mcp.http.enabled: false`) answers 404 or 405, one that refuses the token 401 or 403 (`refuses`); a serve that is
 * restarting fails the request or answers 5xx (`silent`). The probe carries no `initialize`, so it opens no session.
 */
const notServing = new Set([401, 403, 404, 405])

const mcpAnswer = Effect.fn('mcp serve probe')(
  function* (connection: ServeConnection) {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(
      HttpClientRequest.post(`${connection.url}/mcp`).pipe(
        HttpClientRequest.setHeaders({ authorization: `Bearer ${Redacted.value(connection.token)}`, accept: 'application/json, text/event-stream' }),
        HttpClientRequest.bodyText('{}', 'application/json'),
      ),
    )

    if (notServing.has(response.status)) return 'refuses' as const
    return response.status < 500 ? ('serves' as const) : ('silent' as const)
  },
  Effect.orElseSucceed(() => 'silent' as const),
  Effect.provide(FetchHttpClient.layer),
)

/**
 * `notre mcp serve`: the harness as an MCP server on stdin/stdout. While a `notre serve` holds this home, the command
 * boots nothing: it pipes its client to that server's MCP endpoint, whose kernel runs every call, so a turn's tool call
 * never drives a second copy of the thread here — a second kernel would start its own keeper for a warm session the
 * serve already keeps — and a child older than the server runs the server's code. A child born while that serve
 * restarts waits for it on its first message. Only a home no serve holds boots every capability here (exposed tools
 * may come from any of them) — the manifest row omits `capabilities` — and plugin files load as configured. Stdout
 * carries only MCP messages, diagnostics go to stderr.
 */
export const serve = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    expose: repeated('Also serve this operation id or prefix.*; plugins mark the rest.'),
    exclude: repeated('Never serve this operation id or prefix.*.'),
    core: repeated(
      'List only tools.search, tools.describe, tools.call and this operation id or prefix.*, to every client; the rest stays callable through them.',
    ),
    only: repeated('List only these operation ids to clients, hiding every other tool (a code-mode gateway lists codemode.run).'),
  }),
  prepare: () =>
    Effect.gen(function* () {
      const live = yield* LiveServe
      const forwarding = (connection: ServeConnection | undefined): CliPreparation<Forwarding | undefined> => ({
        boot: 'none',
        value: { connection, reconnect: live.connection },
      })
      // A client expects its server at once: a serve that is busy, or that did not prove it is this home's (an older build
      // about to be replaced), is waited for on each message instead (`forwardStdio`), so the client keeps its tools.
      const asked = yield* live.connection.pipe(
        Effect.timeoutOption('3 seconds'),
        Effect.orElseSucceed(() => Option.none()),
      )
      if (Option.isNone(asked)) return forwarding(undefined)
      const found = asked.value
      const answer = Option.isSome(found) ? yield* mcpAnswer(found.value) : ('silent' as const)
      if (Option.isSome(found) && answer === 'serves') return forwarding(found.value)
      if (answer === 'refuses' && Option.isSome(found))
        return yield* failure(
          `notre serve at ${found.value.url} answers no MCP here, and a second kernel beside it would drive its threads twice`,
          'Run notre serve --restart, or notre config set mcp.http.enabled true if it is off.',
          'server_unreachable',
        )
      if (yield* live.held) return forwarding(undefined)
      const ownKernel: CliPreparation<Forwarding | undefined> = { pluginLoad: 'config', value: undefined }

      return ownKernel
    }),
  run: ({ flags, prepared }) =>
    Effect.gen(function* () {
      // The long-lived half of `notre mcp`: an editor's process list shows which server it started.
      titleProcess('notre mcp serve')
      const expose = flags.expose ?? []
      if (prepared !== undefined)
        return yield* forward({
          forwarding: prepared,
          include: expose,
          exclude: flags.exclude ?? [],
          core: flags.core ?? [],
          only: flags.only ?? [],
        })
      const services = yield* cliKernel
      if (expose.length > 0) yield* warnUnmatchedExposes(services.kernel, expose)
      const mcp = yield* Effect.promise(() => import('../index.ts'))
      // Its calls then run in the turn's thread, under the thread's own approval mode and settings.
      const thread = yield* turnThread
      return yield* Layer.launch(
        mcp.layerStdio({
          kernel: services.kernel,
          onBehalfOf: services.participant,
          scope: Option.match(thread, { onNone: () => ({ project: services.project }), onSome: id => ({ project: services.project, thread: id }) }),
          ...(yield* turnAgent),
          ...(yield* turnPreset),
          ...(expose.length === 0 ? {} : { include: expose }),
          ...(flags.exclude === undefined || flags.exclude.length === 0 ? {} : { exclude: flags.exclude }),
          ...(flags.core === undefined || flags.core.length === 0 ? {} : { core: flags.core }),
          ...(flags.only === undefined || flags.only.length === 0 ? {} : { only: flags.only }),
        }),
      )
    }),
})

const pairs = (values: ReadonlyArray<string>, flag: string) =>
  Effect.forEach(values, value => {
    const match = /^([^=]+)=(.*)$/su.exec(value)
    return match?.[1] === undefined || match[2] === undefined
      ? Effect.fail(failure(`--${flag} ${value} is not KEY=VALUE`, `Write --${flag} NAME=value; use secret:ALIAS for credentials.`, 'invalid_value'))
      : Effect.succeed([match[1], match[2]] as const)
  }).pipe(Effect.map(entries => Object.fromEntries(entries)))

const addFlags = Schema.Struct({
  url: Schema.optionalKey(Schema.String.annotate({ description: 'Streamable HTTP endpoint instead of a command.' })),
  header: repeated('HTTP header NAME=value; secret:ALIAS for credentials.'),
  env: repeated('Environment variable NAME=value for the command; secret:ALIAS for credentials.'),
  subscribe: repeated('Resource URI to subscribe to; its updates become events.'),
  tool: repeated('Register only this tool. Default: every tool.'),
  replace: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Replace a server with the same name.' })),
})

const transportOf = Effect.fn('transport of')(function* (options: { readonly command: ReadonlyArray<string>; readonly flags: typeof addFlags.Type }) {
  const [command, ...args] = options.command
  const url = options.flags.url
  const headers = options.flags.header ?? []
  const env = options.flags.env ?? []
  if ((command === undefined) === (url === undefined))
    return yield* failure(
      command === undefined ? 'name a command or a URL for the server' : 'pass either a command or --url, not both',
      'Run `notre mcp add <name> -- <command> [args…]` for a stdio server, or `notre mcp add <name> --url https://…/mcp` for HTTP.',
      'missing_required',
    )
  if (url !== undefined) return { _tag: 'Http' as const, url, ...(headers.length === 0 ? {} : { headers: yield* pairs(headers, 'header') }) }

  return {
    _tag: 'Stdio' as const,
    command: command ?? '',
    ...(args.length === 0 ? {} : { args }),
    ...(env.length === 0 ? {} : { env: yield* pairs(env, 'env') }),
  }
})

/**
 * One server as a person reads it: its name and whether it works on the first line, then the fields that run long — a
 * local command, a URL, the error — under a label, wrapped to the terminal so a command longer than it breaks inside the
 * value column instead of spilling. The block is the vocabulary's `keyValues`, with the label column fixed so the values
 * start in one cell whether the target is a short path or a long URL.
 */
const statusLines = (
  status: {
    readonly name: string
    readonly state: string
    readonly target: string
    readonly operations: ReadonlyArray<string>
    readonly error: string | null
  },
  width: number,
): ReadonlyArray<string> => [
  `${status.name}  ${status.state}  ${status.operations.length} tools`,
  ...presentation.keyValues(
    [
      { key: 'target', value: status.target },
      { key: 'error', value: status.error },
    ],
    { width, indent: '  ', column: 7 },
  ),
  ...status.operations.map(operation => `  ${operation}`),
]

/** What the browser brought back to the loopback redirect. */
interface Answer {
  readonly code: string
  readonly state: string
  readonly error: string | null
}

/**
 * `notre mcp sign-in <name>`: the OAuth sign-in of a remote MCP server, the way `gh auth login` and `claude mcp` run it. A
 * one-shot listener on a loopback port takes the browser's redirect, so the code never passes through a terminal, and
 * the tokens are stored as secret references on the server; nothing here prints one.
 */
export const signIn = defineCliCommand({
  args: Schema.Struct({ name: Schema.String.annotate({ description: 'Server name (`notre mcp list`).' }) }),
  flags: Schema.Struct({
    clientId: Schema.optionalKey(
      Schema.String.annotate({ description: "A client id registered with the server's provider; default: notrecode registers itself." }),
    ),
  }),
  run: ({ args, flags }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const caller = yield* Caller
        const out = yield* Output
        const answered = yield* Deferred.make<Answer>()
        const listener = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
        yield* listener.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest
            const url = new URL(request.url, 'http://127.0.0.1')
            if (url.pathname !== '/callback') return HttpServerResponse.empty({ status: 404 })
            const answer = { code: url.searchParams.get('code') ?? '', state: url.searchParams.get('state') ?? '', error: url.searchParams.get('error') }
            yield* Deferred.succeed(answered, answer)

            return HttpServerResponse.html(
              answer.error === null ? `Signed in to ${args.name}. You can close this tab.` : `The sign-in to ${args.name} was refused. You can close this tab.`,
            )
          }),
        )
        const redirectUri = `${HttpServer.formatAddress(listener.address)}/callback`
        const started = yield* caller.invoke(
          mcpServersSignIn,
          flags.clientId === undefined ? { name: args.name, redirectUri } : { name: args.name, redirectUri, clientId: flags.clientId },
        )
        yield* out.status(`Open this URL in a browser to sign in to ${args.name}:`)
        yield* out.status(started.authorizationUrl)
        const answer = yield* Deferred.await(answered).pipe(Effect.timeoutOption('10 minutes'))
        if (Option.isNone(answer))
          return yield* failure(`the sign-in to ${args.name} was not finished in ten minutes`, `Run \`notre mcp sign-in ${args.name}\` again.`)
        if (answer.value.error !== null)
          return yield* failure(
            `the provider refused the sign-in to ${args.name}: ${answer.value.error}`,
            `Run \`notre mcp sign-in ${args.name}\` again and approve the access it asks for.`,
          )
        const status = yield* caller.invoke(mcpServersSignInComplete, { state: answer.value.state, code: answer.value.code })
        yield* render(
          status,
          out.line(`✓ signed in to ${status.name}: ${status.state}, ${status.operations.length} tools; sign out: notre mcp sign-out ${status.name}`),
        )
      }),
    ),
})

/** `notre mcp add`: register an MCP server whose tools become `mcp.<name>.<tool>` operations. */
export const add = defineCliCommand({
  args: Schema.Struct({
    name: Schema.String.annotate({ description: 'Server name: the <name> in mcp.<name>.<tool>.' }),
    command: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: 'After --: the stdio command and its arguments.' })),
  }),
  flags: addFlags,
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const server: ServerConfig = {
        name: args.name,
        transport: yield* transportOf({ command: args.command ?? [], flags }),
        ...(flags.subscribe === undefined || flags.subscribe.length === 0 ? {} : { subscribe: flags.subscribe }),
        ...(flags.tool === undefined || flags.tool.length === 0 ? {} : { tools: flags.tool }),
      }
      const status = yield* caller.invoke(mcpServersAdd, { server, replace: flags.replace ?? false })
      yield* render(
        status,
        Effect.gen(function* () {
          // A terminal that reports no columns (a pipe, or nothing measured one) gets the width every transcript is
          // read at, the same rule `notre status` follows.
          const settings = yield* CliSettings
          const width = settings.width === undefined || settings.width <= 0 ? 80 : settings.width
          for (const line of statusLines(status, width)) yield* out.line(line)
        }),
      )
    }),
})
