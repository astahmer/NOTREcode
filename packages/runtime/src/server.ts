import { Kernel, type KernelShape, type Participant } from '@maocode/kernel'
import {
  Authenticate,
  type Authenticated,
  type ConnectionRegistry,
  makeNodeHttpServer,
  makeTransportApp,
  type RunningServer,
  Unauthenticated,
} from '@maocode/transport'
import { Duration, Effect, Exit, Layer, Option, Path, Redacted, Ref, Schedule, Schema, Scope, Semaphore, Stream } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { artifactsRoute } from './artifacts-mount.ts'
import { cacheRoute } from './cache-mount.ts'
import type { CacheTokens } from './cache-tokens.ts'
import { invalidConfig, type MaocodeConfig } from './config.ts'
import { type LocalCredential, type LocalMode, LocalSignIn } from './local-sign-in.ts'
import { adminOperations, exposureOf, toolsExposure } from './exposure.ts'
import { mcpEndpoint } from './mcp-endpoint.ts'
import { ownerAuthorityOf, type OwnerAuthority } from './owner-token.ts'
import { withLocalParticipant } from './participant.ts'
import { loadPluginEffect } from './plugin-load.ts'
import { loadPlugin } from './plugin-loaders.gen.ts'
import { Secrets } from './secrets.ts'
import { httpStreamsRoute } from './http-streams-mount.ts'
import { shareLinksRoute } from './share-links-mount.ts'
import { TriggersRuntime } from './triggers-builtin.ts'
import { webhookRoute } from './webhook-mount.ts'
import type { WebAppMountShape } from './web-mount.ts'

/** A peer-facing HTTP app (federation) mounted beside the transport on the same server. */
export type MountedApp = Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, HttpServerRequest.HttpServerRequest | Scope.Scope>

export interface MountedRoute {
  /** Requests whose path starts with this prefix go to `app`; everything else is the transport. */
  readonly prefix: string
  readonly app: MountedApp
}

export interface ServerSettings {
  readonly config: MaocodeConfig
  /** Extra apps mounted on the same address (federation), path-split before the transport sees the request. */
  readonly mounts?: ReadonlyArray<MountedRoute>
  /** Operation ids a hosted plugin serves (the fleet coordinator), added to `server.expose`. */
  readonly extraExpose?: ReadonlyArray<string>
  /** Mount the MCP endpoint (`plugins.builtin.mcp.config.http`) at this path, authenticated by the same `server.tokens`. */
  readonly mcpPath?: `/${string}` | undefined
  /**
   * The web UI the `web-app` built-in registered: its page at `/` and `POST /web/login`, and the browser sessions the
   * transport accepts after `server.tokens` misses. Absent: the transport answers every path, as before.
   */
  readonly web?: WebAppMountShape | undefined
}

export const routesFor = (options: {
  readonly config: MaocodeConfig
  readonly kernel: KernelShape
  readonly federation: ReadonlyArray<MountedRoute>
  /** The resolved cache tokens (`cache-tokens.ts`), or `undefined` when the cache built-in is off: no route is mounted. */
  readonly cacheTokens?: CacheTokens | undefined
}) => {
  const prefix = TriggersRuntime.webhookPrefix(options.config)
  const tokens = options.cacheTokens
  return {
    mounts: [
      ...options.federation,
      ...(prefix === undefined ? [] : [webhookRoute({ kernel: options.kernel, prefix })]),
      artifactsRoute({ kernel: options.kernel }),
      shareLinksRoute({ kernel: options.kernel }),
      httpStreamsRoute({ kernel: options.kernel }),
      ...(tokens === undefined ? [] : [cacheRoute({ kernel: options.kernel, readToken: tokens.readToken, writeToken: tokens.writeToken })]),
    ],
    mcpPath: mcpEndpoint(options.config),
  }
}

export interface StartServerOptions extends ServerSettings {
  readonly kernel: KernelShape
  /** The process's connection registry when it tracks clients (the server-clients plugin); absent keeps today's path. */
  readonly connections?: ConnectionRegistry | undefined
  /** Take the port over from the server that holds it (`mao serve --takeover`): see `ServerHandoff`. */
  readonly handoff?: ServerHandoff | undefined
}

/**
 * A listener handoff: the first bind found the port taken, so `ask` tells the server holding it to stop accepting, and
 * the bind is retried until it succeeds or `within` passes. The kernel is booted before the bind, so the port is closed
 * only for the moments between the old listener's close and this one's listen.
 */
export interface ServerHandoff {
  readonly ask: Effect.Effect<void, unknown>
  readonly within: Duration.Input
}

/** How long a rebind waits for a dead successor's listener to let the port go. */
const handoffSettle = Duration.seconds(10)

/** Node's `listen` error for a port another socket holds, decoded from the cause `ServeError` carries. */
const AddressInUse = Schema.Struct({ cause: Schema.Struct({ code: Schema.Literal('EADDRINUSE') }) })
const addressInUse = Schema.is(AddressInUse)

/**
 * The running server of the server profile. Tokens, exposure and mounts are read per request, so `update` re-keys them
 * without dropping a connection; a changed `server.host` / `server.port` binds the new address first, then closes the
 * old one, whose open connections drain (WebSockets get 1001 Going Away and reconnect).
 */
export interface ServerControl {
  readonly address: Effect.Effect<RunningServer>
  /** Resolves the new token table before anything changes: a missing secret fails and keeps the running settings. */
  readonly update: (settings: ServerSettings) => Effect.Effect<{ readonly rebound: boolean; readonly address: RunningServer }, unknown>
  /**
   * Stops accepting: the listener closes (open WebSockets get 1001 and reconnect to whoever binds the port next) while
   * the kernel keeps running the work it holds. A server handing its port to a successor calls it.
   */
  readonly release: Effect.Effect<void>
  /**
   * Binds the address this server served before `release` again (its bound port, also for `--port 0`): a successor
   * that died before or just after it bound gives the port back. Retries a moment while the dead listener lets go.
   */
  readonly rebind: Effect.Effect<RunningServer, unknown>
}

/** Resolves every `server.tokens` reference; a missing secret or a reused value stops the server from starting. */
const tokenTable = (config: MaocodeConfig) =>
  Effect.gen(function* () {
    const configFile = (yield* Path.Path).join(config.home, 'config.json')
    if (config.server.tokens.length === 0)
      return yield* invalidConfig({
        file: configFile,
        problem: 'server.tokens is empty, so nobody could connect',
        hint: 'Add a token under server.tokens with `mao config edit` and export the secret it references, or run `mao serve` on a loopback bind: it mints secret:SERVER_OWNER itself.',
      })
    const secrets = yield* Secrets
    const resolved = yield* Effect.forEach(config.server.tokens, token => Effect.map(secrets.resolve(token.token), value => ({ token, value })), {
      concurrency: 'unbounded',
    })
    const table = new Map<string, Authenticated>(
      resolved.map(entry => [Redacted.value(entry.value), { participant: entry.token.participant, scope: entry.token.scope ?? {} }]),
    )
    if (table.size < resolved.length)
      return yield* invalidConfig({
        file: configFile,
        problem: 'two server tokens resolve to the same secret value',
        hint: 'Give each participant its own secret, so a connection proves who it is.',
      })
    return table
  })

interface Live {
  tokens: ReadonlyMap<string, Authenticated>
  expose: ReadonlySet<string>
  /** `server.expose` lists `@tools`: what `tools.list` offers is served too (admin operations still need `@admin`). */
  tools: boolean
  /** The operations `tools.list` answered in the current generation. */
  exposedTools: ReadonlySet<string>
  /**
   * Every id this server serves a non-owner credential, `@tools` included: the grant handed to the kernel with each
   * call, so an operation that starts work on the owner's behalf (`runs.start`) can refuse what the caller was not
   * granted. `server.expose` stays this set's ceiling.
   */
  granted: ReadonlySet<string>
  /** The installation owner's credential, when `mao serve` minted one on a loopback or tailnet bind: it is served every operation. */
  owner: OwnerAuthority | undefined
  routes: ReadonlyArray<MountedRoute>
  web: WebAppMountShape | undefined
  /** The page's own credential on a loopback bind (`LocalSignIn.mode`); `undefined` while every browser signs in. */
  local: LocalCredential | undefined
  /** `no-sign-in` guards every request; `local-page` guards `/web/local` only, and other requests sign in. */
  localMode: LocalMode
}

/** A host no browser can open as an origin (`0.0.0.0` accepts every interface, but names none). */
const wildcardHosts = new Set(['', '0.0.0.0', '::', '[::]'])

const unknownToken = () => Effect.fail(new Unauthenticated({ reason: 'unknown token; check the token the client connects with' }))

/** The served page's sign-in endpoints, answered by `web-auth` while it is on. */
const signsIn = (request: HttpServerRequest.HttpServerRequest, path: string): boolean =>
  request.method === 'POST' && (path === '/web/login' || path === '/web/request' || path === '/web/request/status')

/**
 * What the served page answers: its own files and routes (`GET`/`HEAD`). Never the transport's own paths or a WebSocket
 * upgrade, which belong to the frame protocol.
 */
const servesWebApp = (request: HttpServerRequest.HttpServerRequest, path: string): boolean => {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  if (request.headers.upgrade?.toLowerCase() === 'websocket') return false
  return path !== '/health' && !path.startsWith('/invoke/')
}

/**
 * What a browser gets at the page's address while no built-in serves the page: the plugin that would, and the one command
 * that turns it on. A script (no `text/html` in `Accept`) keeps the transport's JSON 404.
 */
const noPageServed = (request: HttpServerRequest.HttpServerRequest, path: string) =>
  servesWebApp(request, path) && (request.headers.accept ?? '').includes('text/html')
    ? HttpServerResponse.text(
        `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>maocode · web UI off</title></head>
<body style="font-family: ui-monospace, monospace; max-width: 40rem; margin: 4rem auto; line-height: 1.5">
<h1>The web UI is turned off</h1>
<p>This server runs, but the <code>web-app</code> plugin that serves this page is off.</p>
<p>Turn it on, then reload: <code>mao plugins enable web-app</code></p>
</body></html>
`,
        { status: 404, contentType: 'text/html; charset=utf-8' },
      )
    : undefined

/** `http://host:port` → `host:port`; `None` for a wildcard bind, which `web.login` refuses to print as an origin. */
const browserAddress = (config: MaocodeConfig, bound: RunningServer): Option.Option<string> =>
  wildcardHosts.has(config.server.host) ? Option.none() : Option.some(bound.url.replace(/^https?:\/\//u, ''))

const ToolIds = Schema.Struct({ operations: Schema.Array(Schema.String), views: Schema.Array(Schema.String) })

const admin = new Set(adminOperations)

/** Everything this server serves a caller: the expanded `server.expose`, plus the current generation's tools under `@tools`. */
export const grantOf = (options: { readonly expose: ReadonlySet<string>; readonly tools: boolean; readonly exposedTools: ReadonlySet<string> }) => {
  const granted = new Set(options.expose)
  if (options.tools) for (const id of options.exposedTools) if (!admin.has(id)) granted.add(id)
  return granted
}

/**
 * Binds the transport for the server profile; lives as long as the runtime's scope. One `HttpServer` carries the
 * transport and every mount (federation, MCP), so peers, MCP clients and WebSocket clients reach one port.
 */
export const startServer = Effect.fn('runtime server start')(function* (options: StartServerOptions) {
  const runtimeScope = yield* Scope.Scope
  const services = yield* Effect.context<Path.Path | Secrets>()
  const live: Live = {
    tokens: new Map(),
    expose: new Set(),
    tools: false,
    exposedTools: new Set(),
    granted: new Set(),
    owner: undefined,
    routes: [],
    web: undefined,
    local: undefined,
    localMode: 'sign-in',
  }
  // One per process: two tabs share it, and a restart hands the page a new one on its next load.
  const localToken = LocalSignIn.mintToken()
  /**
   * The installation owner's own credential: the token `mao serve` minted, or a browser session speaking for that
   * participant. `server.expose` limits what *other* callers may call, so this one is served every operation the local
   * CLI reaches, and hands the kernel no `CallerGrant` — the same standing as a call in this process. A bind anyone can
   * reach has no owner authority at all (`ownerAuthorityOf`).
   */
  const isOwner = (participant: Participant) => live.owner !== undefined && live.owner.participantId === participant.id
  /**
   * The credential the door returns: everyone else gets `granted` as both its grant and its ceiling, and a credential
   * that brought its own ceiling (an invitation's browser guest) keeps it, narrowed to what this server serves. Replacing
   * it with the server's grant would widen a guest to every exposed operation instead of the `@guest` family.
   */
  const credentialOf = (authenticated: Authenticated): Authenticated => {
    // The owner at their own machine: `server.expose` is not its ceiling and nothing here hands the kernel a
    // `CallerGrant` (neither the token table nor a login session carries one), the standing of a local call.
    if (isOwner(authenticated.participant)) return { ...authenticated, owner: true }
    const { ceiling } = authenticated
    return {
      ...authenticated,
      granted: live.granted,
      ceiling: ceiling === undefined ? live.granted : new Set([...ceiling].filter(id => live.granted.has(id))),
      owner: false,
    }
  }
  const authenticate = Layer.succeed(Authenticate, {
    authenticate: (token: string) => {
      const found = live.tokens.get(token)
      if (found !== undefined) return Effect.succeed(credentialOf(found))
      const credentials = live.web?.credentials
      if (credentials === undefined) return unknownToken()
      return Effect.flatMap(Ref.get(credentials), current =>
        Option.match(current, {
          onNone: unknownToken,
          onSome: resolve =>
            Effect.flatMap(resolve(token), session =>
              Option.match(session, {
                onNone: unknownToken,
                onSome: authenticated => Effect.succeed(credentialOf(authenticated)),
              }),
            ),
        }),
      )
    },
  })
  // Per caller: the owner's own credential is served every operation; every other one stays on `server.expose`.
  const transportApp = yield* makeTransportApp({
    expose: (operation, participant) => isOwner(participant) || live.granted.has(operation.id),
    health: true,
    maxFrameBytes: options.config.server.maxFrameBytes,
    maxInFlight: options.config.server.maxInFlight,
    connections: options.connections,
  }).pipe(Effect.provideService(Kernel, options.kernel), Effect.provide(authenticate))
  const app: MountedApp = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const path = request.url.split('?')[0] ?? ''
    const fallbackPort = options.config.server.port
    if (live.localMode === 'no-sign-in') {
      const refused = LocalSignIn.foreignRequest({ request, fallbackPort, mode: live.localMode, exactOrigin: false })
      if (refused !== undefined) return refused
    }
    if (path === '/web/local' && request.method === 'GET') {
      if (live.local === undefined || live.localMode === 'sign-in') return LocalSignIn.none()
      // Another machine (a tailnet proxy, a rebinding page) signs in; another site's or another port's script is refused.
      if (live.localMode === 'local-page' && !LocalSignIn.fromThisMachine(request)) return LocalSignIn.none()
      const refused = LocalSignIn.foreignRequest({ request, fallbackPort, mode: live.localMode, exactOrigin: true })
      if (refused !== undefined) return refused
      return LocalSignIn.session(live.local)
    }
    const mounted = live.routes.find(route => path.startsWith(route.prefix))
    if (mounted !== undefined) return yield* mounted.app
    if (live.web !== undefined && signsIn(request, path)) {
      const signIn = yield* Ref.get(live.web.signIn)
      if (Option.isSome(signIn)) return yield* signIn.value(options.kernel)
    }
    if (live.web !== undefined && servesWebApp(request, path)) {
      const page = yield* Ref.get(live.web.app)
      if (Option.isSome(page)) return yield* page.value(options.kernel)
    }
    return noPageServed(request, path) ?? (yield* transportApp)
  })
  /** The MCP app for one path, built once per path: its tokens are the live table, like the transport's. */
  const mcpApps = new Map<string, MountedApp>()
  const mcpRoute = (path: `/${string}`, participant: MaocodeConfig['participant']) =>
    Effect.gen(function* () {
      const existing = mcpApps.get(path)
      if (existing !== undefined) return { prefix: path, app: existing } satisfies MountedRoute
      const mcp = yield* loadPluginEffect('@maocode/mcp', () => loadPlugin('@maocode/mcp'))
      const built = yield* mcp.makeHttpApp({ kernel: options.kernel, onBehalfOf: participant, path }).pipe(Effect.provide(authenticate))
      mcpApps.set(path, built)
      return { prefix: path, app: built } satisfies MountedRoute
    })

  const bind = (config: MaocodeConfig, web: WebAppMountShape | undefined) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const bound = yield* Effect.gen(function* () {
        // Without client tracking the lazily created WebSocketServer closes at once; the transport binds it on upgrade.
        const server = yield* makeNodeHttpServer({ port: config.server.port, host: config.server.host, websocket: { clientTracking: false } })
        yield* server.serve(app)
        const url = HttpServer.formatAddress(server.address)
        return { url, wsUrl: url.replace(/^http/, 'ws') } satisfies RunningServer
      }).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      )
      if (web !== undefined) yield* Ref.set(web.address, browserAddress(config, bound))
      return { scope, address: bound, host: config.server.host, port: config.server.port }
    })

  const prepare = (settings: ServerSettings) =>
    Effect.gen(function* () {
      const localMode = LocalSignIn.mode(settings.config)
      if (localMode === 'no-sign-in') yield* LocalSignIn.refuseRemoteBind(settings.config, (yield* Path.Path).join(settings.config.home, 'config.json'))
      const local = localMode === 'sign-in' ? undefined : { token: localToken, participant: LocalSignIn.participantOf(settings.config) }
      const configured = yield* tokenTable(settings.config)
      const tokens = local === undefined ? configured : new Map([...configured, [local.token, LocalSignIn.authenticated(local)]])
      const mcp = settings.mcpPath === undefined ? [] : [yield* mcpRoute(settings.mcpPath, settings.config.participant)]
      const expose = new Set(exposureOf([...settings.config.server.expose, ...(settings.extraExpose ?? [])]))
      const tools = settings.config.server.expose.includes(toolsExposure)
      const granted = grantOf({ expose, tools, exposedTools: live.exposedTools })
      const owner = ownerAuthorityOf(settings.config)
      return {
        tokens,
        expose,
        tools,
        granted,
        owner,
        routes: [...(settings.mounts ?? []), ...mcp],
        web: settings.web,
        local,
        localMode,
      }
    })

  // `tools.ids` per generation: a plugin that exposes an operation (or a reload that drops one) changes what `@tools` serves.
  const refreshTools = options.kernel.invokeEncoded('tools.ids', {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ToolIds)),
    Effect.map(list => new Set([...list.operations, ...list.views])),
    withLocalParticipant({ participant: options.config.participant, project: null }),
    Effect.tap(ids =>
      Effect.sync(() => {
        live.exposedTools = ids
        live.granted = grantOf({ expose: live.expose, tools: live.tools, exposedTools: ids })
      }),
    ),
    Effect.catchCause(cause => Effect.logDebug('the server could not list the exposed tools; @tools serves none until the next generation', cause)),
  )

  const first = yield* prepare(options)
  Object.assign(live, first)
  if (first.tools) yield* refreshTools
  yield* Effect.forkIn(
    Stream.runForEach(options.kernel.generations, () => (live.tools ? refreshTools : Effect.void)),
    runtimeScope,
  )
  const handoff = options.handoff
  const firstBind =
    handoff === undefined
      ? bind(options.config, first.web)
      : bind(options.config, first.web).pipe(
          Effect.catchIf(addressInUse, () =>
            handoff.ask.pipe(
              Effect.andThen(
                bind(options.config, first.web).pipe(
                  Effect.retry({ while: addressInUse, schedule: Schedule.spaced('10 millis').pipe(Schedule.upTo({ duration: handoff.within })) }),
                ),
              ),
            ),
          ),
          Effect.withSpan('runtime server handoff'),
        )
  const current = yield* Ref.make(yield* firstBind)
  yield* Effect.addFinalizer(() => Effect.flatMap(Ref.get(current), each => Scope.close(each.scope, Exit.void)))
  const lock = yield* Semaphore.make(1)

  const control: ServerControl = {
    address: Effect.map(Ref.get(current), each => each.address),
    update: settings =>
      lock.withPermit(
        Effect.gen(function* () {
          const next = yield* prepare(settings)
          const running = yield* Ref.get(current)
          const rebound = running.host !== settings.config.server.host || running.port !== settings.config.server.port
          // Make before break: the new address listens before the old one stops accepting.
          const fresh = rebound ? yield* bind(settings.config, next.web) : running
          Object.assign(live, next)
          if (rebound) {
            yield* Ref.set(current, fresh)
            yield* Effect.forkIn(Scope.close(running.scope, Exit.void), runtimeScope)
          }
          return { rebound, address: fresh.address }
        }).pipe(Effect.provideContext(services), Effect.provideService(Scope.Scope, runtimeScope), Effect.withSpan('runtime server update')),
      ),
    release: lock.withPermit(Effect.flatMap(Ref.get(current), each => Scope.close(each.scope, Exit.void))).pipe(Effect.withSpan('runtime server release')),
    rebind: lock.withPermit(
      Effect.gen(function* () {
        const released = yield* Ref.get(current)
        const port = Number(new URL(released.address.url).port)
        const config = { ...options.config, server: { ...options.config.server, host: released.host, port } }
        const fresh = yield* bind(config, live.web).pipe(
          Effect.retry({ while: addressInUse, schedule: Schedule.spaced('10 millis').pipe(Schedule.upTo({ duration: handoffSettle })) }),
        )
        yield* Ref.set(current, { ...fresh, port: released.port })
        return fresh.address
      }).pipe(Effect.provideContext(services), Effect.provideService(Scope.Scope, runtimeScope), Effect.withSpan('runtime server rebind')),
    ),
  }
  return control
})
