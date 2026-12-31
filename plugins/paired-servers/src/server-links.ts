import { callerIsPerson, CurrentInvocation } from '@notrecode/kernel/invocation'
import { PairedCaller, type WebServer } from '@notrecode/runtime-contracts/servers'
import { CallerClaims } from '@notrecode/transport/caller-claim'
import { connect, type ConnectionStatus, type TransportClient } from '@notrecode/transport/client'
import { type Cause, Clock, Duration, Effect, Exit, Fiber, Layer, Option, Schedule, Scope, Stream, SynchronizedRef } from 'effect'
import { Socket } from 'effect/socket'
import { type LinkStatus, WebServerFailure } from './contracts.ts'

interface LinkState {
  readonly client: TransportClient | undefined
  /** The client's own scope: closing it closes its socket. */
  readonly scope: Scope.Closeable | undefined
  /** The token last read: `client` signed in with it, and without a client the next dial uses it, so neither asks a secret store again. */
  readonly token: string | undefined
  /** When that server refused `token`: it is dialed with again, and read again only once `tokenRetryAfter` is over. */
  readonly refusedAt: number | undefined
  readonly status: LinkStatus
  /** When the last dial or token read failed; a call inside its retry window answers offline without trying again. */
  readonly failedAt: number | undefined
  /** The token read that failed at `failedAt`, answered again inside the window so its re-pair hint is not lost. */
  readonly tokenFailure: Cause.Cause<WebServerFailure> | undefined
  readonly lastSeenAt: number | null
}

export interface ServerLinkOptions {
  readonly servers: ReadonlyArray<WebServer>
  readonly tokenOf: (server: WebServer) => Effect.Effect<string, WebServerFailure>
  readonly webSocket?: Layer.Layer<Socket.WebSocketConstructor> | undefined
  /** How long one dial may take before the server counts as offline. Default 1.5 s. */
  readonly openTimeout?: Duration.Input | undefined
  /** How long an offline server is left alone before a call dials it again. Default 10 s. */
  readonly retryAfter?: Duration.Input | undefined
  /**
   * How long a token that could not be read is left alone. Default 5 min: each read asks the secret stores' CLIs (keychain,
   * bw), seconds apiece on a loaded machine, and a missing token stays missing until the server is paired again. A token the
   * server refused is read again no sooner either.
   */
  readonly tokenRetryAfter?: Duration.Input | undefined
  /**
   * Pings a quiet link and drops it once nothing answers (`ConnectOptions.heartbeat`): a machine that went silent without
   * closing its socket (asleep, a dropped Tailscale path) reads `connecting`, not `online`. Default 10 s + 10 s, as the page.
   */
  readonly heartbeat?: { readonly interval: Duration.Input; readonly timeout: Duration.Input } | undefined
  /** When each server last answered before this generation started (kept across restarts). */
  readonly lastAnswered?: ReadonlyMap<string, number> | undefined
}

export interface ServerLinks {
  /** The paired server's socket, dialed on first use and redialed by the client itself after a drop. */
  readonly client: (server: WebServer) => Effect.Effect<TransportClient, WebServerFailure>
  /**
   * The connection a call that changes something goes over: the shared one for a person, and for anyone else one of its
   * own that names the caller, open as long as the scope. Fails before anything is sent when that server does not take the name.
   */
  readonly acting: (server: WebServer) => Effect.Effect<TransportClient, WebServerFailure, Scope.Scope>
  /** The token stored under this alias changed: the servers paired with it read it at their next call, without waiting. */
  readonly tokenStored: (alias: string) => Effect.Effect<void>
  readonly status: (server: WebServer) => Effect.Effect<{ readonly status: LinkStatus; readonly lastSeenAt: number | null }>
}

const offline = (server: WebServer, reason: string) =>
  new WebServerFailure({
    message: `${server.name} is offline: ${reason}`,
    hint: `Start \`notre serve\` on ${server.name} (or check \`notre servers list\`); its threads come back on their own once it answers.`,
  })

/** That server answered, and does not take the token it was paired with. */
const refused = (server: WebServer) =>
  new WebServerFailure({
    message: `${server.name} refused the token this installation keeps for it`,
    hint: `Pair it again with a fresh link: run \`notre web sign-in\` on ${server.name}, then \`notre servers add ${server.name} <url> --code <code> --replace\` here.`,
  })

/** That server answered, and would not run the call under the caller's own name. */
const unnamed = (server: WebServer, reason: string, hint: string) =>
  new WebServerFailure({ message: `${server.name} did not take this from an agent: ${reason}`, hint })

const linkStatusOf = (status: ConnectionStatus): LinkStatus => {
  if (status === 'connected') return 'online'
  return status === 'reconnecting' ? 'connecting' : 'offline'
}

/** `http(s)://` is the address a paired server is recorded with; its WebSocket listens on the same one as `ws(s)://`. */
const webSocketUrl = (url: string) => url.replace(/\/+$/u, '').replace(/^http(s?):\/\//u, 'ws$1://')

/**
 * One socket per paired server, owned by the plugin generation that made it: dialed lazily, so a server nobody reads
 * costs nothing, and kept open, so reads and live streams share it and resume from their cursor after a drop.
 */
export const makeServerLinks = Effect.fn('server links make')(function* (options: ServerLinkOptions) {
  const scope = yield* Effect.scope
  const retryAfter = Duration.toMillis(Duration.fromInputUnsafe(options.retryAfter ?? '10 seconds'))
  const tokenRetryAfter = Duration.toMillis(Duration.fromInputUnsafe(options.tokenRetryAfter ?? '5 minutes'))
  const states = new Map(
    yield* Effect.forEach(options.servers, server =>
      Effect.map(
        SynchronizedRef.make<LinkState>({
          client: undefined,
          scope: undefined,
          token: undefined,
          refusedAt: undefined,
          status: 'unknown',
          failedAt: undefined,
          tokenFailure: undefined,
          lastSeenAt: options.lastAnswered?.get(server.name) ?? null,
        }),
        state => [server.name, state] as const,
      ),
    ),
  )

  const stateOf = (server: WebServer) => {
    const state = states.get(server.name)
    return state === undefined ? Effect.fail(offline(server, 'it is not paired with this server')) : Effect.succeed(state)
  }

  const follow = (state: SynchronizedRef.SynchronizedRef<LinkState>, client: TransportClient, owner: Scope.Scope) =>
    client.status.pipe(
      Stream.runForEach(status =>
        Effect.flatMap(Clock.currentTimeMillis, now =>
          // The last moment it answered: now while connected, and the moment the link dropped, not when it was dialed.
          SynchronizedRef.update(state, current => ({
            ...current,
            status: linkStatusOf(status),
            lastSeenAt: status === 'connected' || current.status === 'online' ? now : current.lastSeenAt,
          })),
        ),
      ),
      Effect.forkIn(owner),
    )

  const dial = (server: WebServer, state: SynchronizedRef.SynchronizedRef<LinkState>) =>
    SynchronizedRef.modifyEffect(state, (current): Effect.Effect<readonly [Exit.Exit<TransportClient, WebServerFailure>, LinkState]> =>
      Effect.gen(function* () {
        if (current.client !== undefined && current.status !== 'offline') return [Exit.succeed(current.client), current] as const
        const now = yield* Clock.currentTimeMillis
        if (current.failedAt !== undefined && now - current.failedAt < (current.tokenFailure === undefined ? retryAfter : tokenRetryAfter)) {
          if (current.tokenFailure !== undefined) return [Exit.failCause(current.tokenFailure), current] as const
          return [Exit.fail(current.refusedAt === undefined ? offline(server, 'its last dial failed') : refused(server)), current] as const
        }
        // Without a client, `token` is the one the last dial failed with: a silent server says nothing against it, and a
        // refused one stays refused until it is stored again (`tokenStored`), so no store is asked for it at every dial.
        const spent = current.refusedAt !== undefined && now - current.refusedAt >= tokenRetryAfter
        const held = current.client === undefined && !spent ? current.token : undefined
        const token = yield* Effect.exit(held === undefined ? options.tokenOf(server) : Effect.succeed(held))
        // A token that cannot be read stays unreadable until the server is paired again: leave it alone like a silent server.
        if (Exit.isFailure(token)) return [Exit.failCause(token.cause), { ...current, failedAt: now, tokenFailure: token.cause }] as const
        // A client the server ended (a refused token) is replaced: its socket and status follower go with its scope.
        if (current.scope !== undefined) yield* Scope.close(current.scope, Exit.void)
        const child = yield* Scope.fork(scope)
        const dialed = yield* connect(webSocketUrl(server.url), {
          token: token.value,
          openTimeout: options.openTimeout ?? '1500 millis',
          heartbeat: options.heartbeat ?? { interval: '10 seconds', timeout: '10 seconds' },
        }).pipe(Scope.provide(child), Effect.provide(options.webSocket ?? Socket.layerWebSocketConstructorGlobal), Effect.exit)
        if (Exit.isFailure(dialed)) {
          yield* Scope.close(child, Exit.void)
          const denied = Option.exists(Exit.findErrorOption(dialed), error => error._tag === 'Unauthenticated')
          return [
            Exit.fail(denied ? refused(server) : offline(server, 'it did not answer')),
            {
              client: undefined,
              scope: undefined,
              token: token.value,
              // Counted from the first refusal of this token: a dial that repeats it does not put the next read off.
              refusedAt: denied ? (held === undefined ? now : (current.refusedAt ?? now)) : undefined,
              status: 'offline',
              failedAt: now,
              tokenFailure: undefined,
              lastSeenAt: current.lastSeenAt,
            },
          ] as const
        }
        yield* follow(state, dialed.value, child)

        return [
          Exit.succeed(dialed.value),
          {
            client: dialed.value,
            scope: child,
            token: token.value,
            refusedAt: undefined,
            status: 'online',
            failedAt: undefined,
            tokenFailure: undefined,
            lastSeenAt: now,
          },
        ] as const
      }),
    ).pipe(
      Effect.flatten,
      // The link's own work, not the caller's: a list read gives up after 1.5 s, and the token read it cut off would leave
      // nothing behind, so the next call would start the secret stores' CLIs again, and again.
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    )

  const client = Effect.fn('server link dial')(function* (server: WebServer) {
    yield* Effect.annotateCurrentSpan({ server: server.name })

    return yield* dial(server, yield* stateOf(server))
  })

  const acting = Effect.fn('server link act')(function* (server: WebServer) {
    yield* Effect.annotateCurrentSpan({ server: server.name })
    // The shared link first: it answers for a machine that is off, and holds the token.
    const shared = yield* client(server)
    if (yield* callerIsPerson) return shared
    const { token } = yield* SynchronizedRef.get(yield* stateOf(server))
    if (token === undefined) return yield* offline(server, 'it did not answer')
    const agent = PairedCaller.idOf((yield* CurrentInvocation).participant.id)
    const named = yield* connect(CallerClaims.at(webSocketUrl(server.url), { agent }), {
      token,
      openTimeout: options.openTimeout ?? '1500 millis',
      // Never redialed: what answers next has not shown yet that it takes the name.
      reconnect: Schedule.recurs(0),
    }).pipe(
      Effect.provide(options.webSocket ?? Socket.layerWebSocketConstructorGlobal),
      Effect.mapError(error =>
        error._tag === 'Unauthenticated'
          ? unnamed(server, error.reason, `Pair ${server.name} again as its owner (\`notre servers add\`), or send it yourself.`)
          : offline(server, 'it did not answer'),
      ),
    )
    // A server that does not know the name runs the call as the person who paired it, and its welcome says so.
    if (named.participant.kind !== 'agent' || named.participant.id !== agent)
      return yield* unnamed(server, 'its version would show it as written by you', `Update NOTREcode on ${server.name}, or send it yourself.`)

    return named
  })

  const tokenStored = (alias: string) =>
    Effect.forEach(
      options.servers.filter(server => server.token === `secret:${alias}`),
      server =>
        Effect.flatMap(Effect.orDie(stateOf(server)), state =>
          SynchronizedRef.update(state, current => ({
            ...current,
            token: current.client === undefined ? undefined : current.token,
            refusedAt: undefined,
            failedAt: undefined,
            tokenFailure: undefined,
          })),
        ),
      { discard: true },
    )

  const links: ServerLinks = {
    client,
    acting,
    tokenStored,
    status: server =>
      Effect.matchEffect(stateOf(server), {
        onFailure: () => Effect.succeed({ status: 'unknown' as const, lastSeenAt: null }),
        onSuccess: state => Effect.map(SynchronizedRef.get(state), current => ({ status: current.status, lastSeenAt: current.lastSeenAt })),
      }),
  }
  return links
})
