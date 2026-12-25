import type { KeyIdentity } from '@notrecode/federation/identity'
import { Clock, Duration, Effect, Exit, Layer, Match, Schedule, Schema, Scope, Stream } from 'effect'
import { Base64Url } from 'effect/encoding'
import { HttpClient, HttpClientError, type HttpClientRequest, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { Socket } from 'effect/socket'
import type { PeerApp } from './config.ts'
import { Bytes, channelError, ClientAuth, ChannelMessages, HostAuth, relayCryptoLayer, type SecureSession } from './channel.ts'
import { dialRelayCarrier, openChannel } from './client.ts'

/**
 * Installation-to-installation traffic over the relay (VT8): an installation with no public URL publishes
 * `relays://<relay>/v1/rendezvous/<id>/<installation did>` as its federation URL, and a paired peer reaches its
 * peer-facing HTTP app through the same end-to-end encrypted channel a phone uses. One channel carries one HTTP
 * exchange: `Request`, then `Head`, `Chunk`s and `End`. The relay forwards ciphertext only.
 */

export type { PeerApp } from './config.ts'

export interface PeerTarget {
  readonly socketUrl: string
  readonly rendezvous: string
  readonly installation: string
  /** The relay WebSocket base URL the peer is reached through, for the carrier path both sides show. */
  readonly via: string
  /** The path and query under the peer URL, `/` when none. */
  readonly path: string
}

const peerUrlPattern = /^(relays?):\/\/([^/?#]+)\/v1\/rendezvous\/([A-Za-z0-9_-]+)\/(did:key:z[1-9A-HJ-NP-Za-km-z]+)(\/[^?#]*)?(\?[^#]*)?$/

export const PeerUrls = {
  /** The base URL peers dial: path segments, so `${url}/federation/call` stays a valid peer URL. */
  format: (options: { readonly relay: string; readonly rendezvous: string; readonly installation: string }): string =>
    `${options.relay.replace(/^wss:/, 'relays:').replace(/^ws:/, 'relay:').replace(/\/+$/, '')}/v1/rendezvous/${options.rendezvous}/${options.installation}`,
  /** The relay socket, rendezvous, pinned installation and path of a peer URL; `undefined` for any other URL. */
  parse: (url: string): PeerTarget | undefined => {
    const match = peerUrlPattern.exec(url)
    if (match === null) return undefined
    const [, scheme, host, rendezvous, installation, path, query] = match
    if (scheme === undefined || host === undefined || rendezvous === undefined || installation === undefined) return undefined
    const relay = `${scheme === 'relays' ? 'wss' : 'ws'}://${host}`
    return {
      socketUrl: `${relay}/v1/rendezvous/${rendezvous}?role=client`,
      rendezvous,
      installation,
      via: relay,
      path: `${path ?? '/'}${query ?? ''}`,
    }
  },
}

const Headers = Schema.Record(Schema.String, Schema.String)

const TunnelRequest = Schema.TaggedStruct('Request', { method: Schema.String, path: Schema.String, headers: Headers, body: Schema.String })

const TunnelReply = Schema.Union([
  Schema.TaggedStruct('Head', { status: Schema.Int, headers: Headers }),
  Schema.TaggedStruct('Chunk', { data: Schema.String }),
  Schema.TaggedStruct('End', {}),
])
type TunnelReply = typeof TunnelReply.Type

/** Well under the relay's 1 MiB frame limit once base64url, sealed and base64url again. */
const chunkBytes = 64 * 1024

const bodyBytes = (request: HttpClientRequest.HttpClientRequest): Uint8Array | undefined =>
  Match.value(request.body).pipe(
    Match.tag('Empty', () => new Uint8Array()),
    Match.tag('Uint8Array', body => body.body),
    Match.orElse(() => undefined),
  )

const transportError = (request: HttpClientRequest.HttpClientRequest, description: string, cause?: unknown) =>
  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, description, cause }) })

/** Opens an `http` channel to the installation behind `target`, authenticated with this installation's paired key. */
const openPeerChannel = Effect.fn('relay peer channel open')(function* (target: PeerTarget, identity: KeyIdentity) {
  const channel = yield* openChannel({
    carrier: yield* dialRelayCarrier({ socketUrl: target.socketUrl, via: target.via }),
    rendezvous: target.rendezvous,
    installation: target.installation,
    mode: 'resume',
  })
  const auth: ClientAuth = {
    _tag: 'Resume',
    device: identity.did,
    sig: yield* identity.sign(ChannelMessages.devicePayload(channel.session.transcriptHash)),
    channel: 'http',
  }
  yield* channel.send(ChannelMessages.encode(ClientAuth, auth))
  const answer = yield* Effect.flatMap(channel.next, ChannelMessages.decode(HostAuth))
  if (answer._tag === 'Refused') return yield* channelError('refused', answer.reason)
  if (answer._tag !== 'Resumed') return yield* channelError('handshake', 'unexpected answer to Resume')

  return channel
})

type PeerChannel = Effect.Success<ReturnType<typeof openPeerChannel>>

/** One open `http` channel and the scope that closes it. */
interface Pooled {
  readonly channel: PeerChannel
  readonly scope: Scope.Closeable
  idleSince: number
}

export interface RelayHttpClientOptions {
  readonly underlying: HttpClient.HttpClient
  readonly identity: KeyIdentity
  /** Default: the runtime's global `WebSocket` (Node 22+, browsers, workerd). */
  readonly webSocket?: Socket.WebSocketConstructor['Service'] | undefined
  /**
   * Keep a channel open after an exchange and send the next request to the same installation on it, skipping the relay
   * round trip and the X25519 handshake. Default true; `false` opens one channel per exchange.
   */
  readonly reuse?: boolean | undefined
  /** How long an unused channel stays open. Default 30 seconds. */
  readonly idle?: Duration.Input | undefined
  /** Idle channels kept per installation. Default 4. */
  readonly maxIdle?: number | undefined
}

/**
 * An `HttpClient` that sends requests to `relay://` / `relays://` peer URLs through the relay, as the paired
 * installation `identity`, and everything else through `underlying`. The response body streams as the peer answers,
 * so a federation watch (NDJSON) works too. A channel whose response was read to its end goes back to a per-installation
 * pool for the next request; one whose consumer stopped early closes. The runtime scope owns every channel, idle or in use.
 */
export const makeRelayHttpClient = Effect.fn('relay peer client')(function* (options: RelayHttpClientOptions) {
  const reuse = options.reuse ?? true
  const idleMillis = Duration.toMillis(Duration.fromInputUnsafe(options.idle ?? Duration.seconds(30)))
  const maxIdle = options.maxIdle ?? 4
  const runtimeScope = yield* Effect.scope
  const pools = new Map<string, Array<Pooled>>()
  const environment = Layer.mergeAll(relayCryptoLayer, Layer.succeed(Socket.WebSocketConstructor, options.webSocket ?? (url => new globalThis.WebSocket(url))))

  const close = (pooled: Pooled) => Scope.close(pooled.scope, Exit.void)
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    for (const [key, pool] of pools) {
      const stale = pool.filter(pooled => now - pooled.idleSince >= idleMillis)
      pools.set(
        key,
        pool.filter(pooled => !stale.includes(pooled)),
      )
      yield* Effect.forEach(stale, close, { discard: true })
    }
  })
  yield* sweep.pipe(Effect.repeat(Schedule.spaced(Duration.millis(Math.max(1_000, idleMillis / 2)))), Effect.forkScoped)
  yield* Effect.addFinalizer(() => Effect.sync(() => pools.clear()))

  const open = (target: PeerTarget) =>
    Effect.gen(function* () {
      // Until the body is read, the channel has no idle pool entry for teardown to find.
      const scope = yield* Scope.fork(runtimeScope, 'sequential')
      const channel = yield* openPeerChannel(target, options.identity).pipe(
        Scope.provide(scope),
        Effect.onError(cause => Scope.close(scope, Exit.failCause(cause))),
      )

      return { channel, scope, idleSince: 0 } satisfies Pooled
    })

  const release = (key: string, pooled: Pooled) =>
    Effect.gen(function* () {
      const pool = pools.get(key) ?? []
      if (!reuse || pool.length >= maxIdle) return yield* close(pooled)
      pooled.idleSince = yield* Clock.currentTimeMillis
      pools.set(key, [...pool, pooled])
    })

  /** Sends the request and reads the response head; a closed pooled channel fails here, before any reply arrived. */
  const exchange = (pooled: Pooled, request: HttpClientRequest.HttpClientRequest, target: PeerTarget, body: Uint8Array) =>
    Effect.gen(function* () {
      yield* pooled.channel.send(
        ChannelMessages.encode(TunnelRequest, {
          _tag: 'Request',
          method: request.method,
          path: target.path,
          headers: { ...request.headers },
          body: Base64Url.encode(body),
        }),
      )
      const reply = Effect.flatMap(pooled.channel.next, ChannelMessages.decode(TunnelReply))
      const head = yield* reply
      if (head._tag !== 'Head') return yield* channelError('handshake', `expected the response head, got ${head._tag}`)

      return { head, reply }
    }).pipe(Effect.onError(() => close(pooled)))

  return HttpClient.make(request => {
    const target = PeerUrls.parse(request.url)
    if (target === undefined) return options.underlying.execute(request)
    const body = bodyBytes(request)
    if (body === undefined) return Effect.fail(transportError(request, 'a streamed request body cannot cross the relay; send it as bytes'))
    const key = `${target.socketUrl} ${target.installation}`
    return Effect.gen(function* () {
      const idle = pools.get(key)?.pop()
      // A pooled channel the installation closed meanwhile (revocation, restart) fails before its head: the request never
      // reached the peer app, so it goes out once more on a fresh channel, whose handshake also re-checks the pairing.
      const started =
        idle === undefined
          ? yield* Effect.flatMap(open(target), fresh => Effect.map(exchange(fresh, request, target, body), result => ({ pooled: fresh, ...result })))
          : yield* exchange(idle, request, target, body).pipe(
              Effect.map(result => ({ pooled: idle, ...result })),
              Effect.catch(() =>
                Effect.flatMap(open(target), fresh => Effect.map(exchange(fresh, request, target, body), result => ({ pooled: fresh, ...result }))),
              ),
            )

      let ended = false
      const chunks = Stream.fromEffectRepeat(started.reply).pipe(
        Stream.takeWhile((message): message is Extract<TunnelReply, { readonly _tag: 'Chunk' }> => {
          if (message._tag === 'End') ended = true
          return message._tag === 'Chunk'
        }),
        Stream.mapEffect(message => {
          const bytes = Bytes.fromBase64Url(message.data)
          return bytes === undefined ? Effect.fail(channelError('tampered', 'a response chunk is not base64url')) : Effect.succeed(bytes)
        }),
        Stream.ensuring(Effect.suspend(() => (ended ? release(key, started.pooled) : close(started.pooled)))),
      )
      const response = HttpServerResponse.stream(chunks, { status: started.head.status, headers: started.head.headers })
      return HttpServerResponse.toClientResponse(response, { request })
    }).pipe(
      Effect.provide(environment),
      Effect.mapError(error => transportError(request, `the relay channel to ${target.installation} failed: ${error.message}`, error)),
      Effect.withSpan('relay peer request', { attributes: { installation: target.installation, reused: reuse } }),
    )
  })
})

/**
 * One exchange on the host side of an `http` channel: decrypts the request, runs it through the peer app (federation's),
 * and seals the response back in chunks. The host repeats it until the channel closes, so a peer reuses its channel.
 */
export const serveHttpTunnel = Effect.fn('relay peer serve')(function* <ReadError, WriteError>(options: {
  readonly session: SecureSession
  readonly next: Effect.Effect<Uint8Array, ReadError>
  /** The largest request the peer may send. */
  readonly maxBytes: number
  readonly sealed: (session: SecureSession, plaintext: Uint8Array) => Effect.Effect<void, WriteError>
  readonly app: PeerApp
}) {
  const reply = (message: TunnelReply) => options.sealed(options.session, ChannelMessages.encode(TunnelReply, message))
  const request = yield* Effect.flatMap(options.session.receive(options.next, options.maxBytes), ChannelMessages.decode(TunnelRequest))
  const body = Bytes.fromBase64Url(request.body)
  if (body === undefined) return yield* channelError('tampered', 'the request body is not base64url')
  const init: RequestInit = { method: request.method, headers: request.headers }
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = Uint8Array.from(body)
  const web = new Request(`http://peer.invalid${request.path}`, init)
  const response = yield* options.app.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)),
    Effect.catchCause(cause =>
      Effect.as(
        Effect.logWarning('relay peer app failed', cause),
        HttpServerResponse.jsonUnsafe({ error: 'the peer app failed; see the host log' }, { status: 500 }),
      ),
    ),
  )
  const answer = HttpServerResponse.toWeb(response, { context: yield* Effect.context<never>() })
  yield* reply({ _tag: 'Head', status: answer.status, headers: Object.fromEntries(answer.headers) })
  if (answer.body !== null) {
    const source = answer.body
    yield* Stream.fromReadableStream({ evaluate: () => source, onError: cause => channelError('tampered', `the peer app body failed: ${String(cause)}`) }).pipe(
      Stream.runForEach(bytes =>
        Effect.forEach(
          Array.from({ length: Math.ceil(bytes.length / chunkBytes) }, (_, index) => bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes)),
          slice => reply({ _tag: 'Chunk', data: Base64Url.encode(slice) }),
          { discard: true },
        ),
      ),
    )
  }
  yield* reply({ _tag: 'End' })
})
