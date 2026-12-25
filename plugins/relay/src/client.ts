import { KeyIdentities, type KeyIdentity } from '@notrecode/federation/identity'
import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer, Option, Queue, Schema } from 'effect'
import { Base64Url } from 'effect/encoding'
import { Socket } from 'effect/socket'
import { type Carrier, type CarrierPath, CarrierClosed, CarrierMalformed, CarrierWriteFailed, type DirectCarrier, DirectReach } from './carrier.ts'
import {
  Bytes,
  channelError,
  askCodeOf,
  ClientAuth,
  ChannelMessages,
  HostAuth,
  type PairingMode,
  relayCryptoLayer,
  sasOf,
  type SecureSession,
  startClient,
} from './channel.ts'
import type { PairingDoor } from './door.ts'
import { type PairingLink, parseRelayUrl, relayUrlOf, type ThreadLink } from './link.ts'
import { defaultHeadStarts, raceCarriers } from './race.ts'
import { askRefusals } from './refusals.ts'

export { PairingLinks, type PairingLink, ThreadLinks, type ThreadLink } from './link.ts'
export { relayCryptoLayer } from './channel.ts'

/**
 * Everything a paired device keeps: where the installation is, which did to pin, its own Ed25519 seed and its token.
 * The browser stores it in `localStorage`; it never leaves the device.
 */
export const DeviceCredentials = Schema.Struct({
  relay: Schema.String,
  rendezvous: Schema.String,
  installation: Schema.String,
  deviceId: Schema.String,
  name: Schema.String,
  /** The device's Ed25519 seed, base64url. */
  seed: Schema.String,
  token: Schema.String,
  /**
   * The direct reach that reached the installation last (a LAN address, an iroh endpoint's reach), so a later resume
   * races it before the relay instead of always taking the relay. Optional: credentials stored before the direct
   * carriers existed still decode and resume over the relay.
   */
  reaches: Schema.optionalKey(Schema.Array(DirectReach)),
})
export type DeviceCredentials = typeof DeviceCredentials.Type

/** The `relay://` / `relays://` transport URL to `connect` to with these credentials. */
const transportUrlOf = (credentials: DeviceCredentials) =>
  relayUrlOf({ relay: credentials.relay, rendezvous: credentials.rendezvous, installation: credentials.installation })

const handshakeFailed = (message: string) => channelError('handshake', message)

/**
 * The relay WebSocket as a carrier: base64url text frames on the wire, records to and from `channel.ts`. Dialing it is
 * the only thing here that touches a socket, so every channel caller takes a carrier instead.
 */
export const dialRelayCarrier = Effect.fn('relay carrier dial')(function* (options: { readonly socketUrl: string; readonly via: string }) {
  const makeWebSocket = yield* Socket.WebSocketConstructor
  const raw = yield* Socket.fromWebSocket(
    Effect.acquireRelease(
      Effect.try({
        try: () => makeWebSocket(options.socketUrl),
        catch: cause => new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: 'Unknown', cause }) }),
      }),
      webSocket => Effect.sync(() => webSocket.close(1000)),
    ),
    { disableReconnects: true },
  )
  const pull = yield* Socket.readerString(raw)
  const writer = yield* raw.writer

  const pending: Array<string> = []
  const receive = Effect.gen(function* () {
    while (pending.length === 0) {
      const batch = yield* pull.pipe(
        Effect.mapError(error =>
          error.reason._tag === 'SocketCloseError'
            ? new CarrierClosed({ code: error.reason.code, reason: error.reason.closeReason ?? 'the relay closed the channel' })
            : new CarrierClosed({ code: 1006, reason: 'the relay socket failed' }),
        ),
      )
      pending.push(...batch)
    }
    const text = pending.shift() ?? ''
    const bytes = Bytes.fromBase64Url(text)
    if (bytes === undefined) return yield* new CarrierMalformed({ message: 'a relay frame is not base64url' })

    return bytes
  })
  const send = (record: Uint8Array) => writer.write(Base64Url.encode(record)).pipe(Effect.mapError(error => new CarrierWriteFailed({ message: error.message })))
  const path: CarrierPath = { kind: 'relay', via: options.via }
  return { path, receive, send } satisfies Carrier
})

/** Ladder order of the direct kinds: LAN before iroh, and the relay after both. */
const ladder: ReadonlyArray<DirectReach['kind']> = ['lan', 'iroh']

/** How long each rung waits behind the race's start; tests shorten them, the defaults are the plan's happy eyeballs. */
export interface HeadStarts {
  readonly lan: Duration.Input
  readonly iroh: Duration.Input
  readonly relay: Duration.Input
}

/**
 * The carrier a joiner reaches the installation on: the relay alone when the offer listed no direct reach (or this side
 * has no carrier for it), else a race of LAN direct, iroh and the relay with their head starts, the first established
 * winning. Whichever wins, the same end-to-end handshake runs over it, so a direct path changes the latency, never the trust.
 *
 * `pairByCode` races it for a join, and the resume paths (`RelaySocket`, the portal attach) race it too, over the reach
 * their credentials or their link carry, so a thread resumed on the same network skips the relay as well.
 */
export const dialInstallation = (options: {
  readonly relay: string
  readonly rendezvous: string
  readonly installation: string
  readonly identity: KeyIdentity
  readonly reaches: ReadonlyArray<DirectReach>
  readonly carriers: ReadonlyArray<DirectCarrier>
  /** Default: the path ladder's own happy eyeballs. */
  readonly headStarts?: HeadStarts | undefined
}) => {
  const headStarts = options.headStarts ?? defaultHeadStarts
  const direct = ladder.flatMap(kind =>
    options.reaches
      .filter(reach => reach.kind === kind)
      .flatMap(reach =>
        options.carriers
          .filter(carrier => carrier.kind === kind)
          .map(carrier => ({
            kind,
            headStart: headStarts[kind],
            dial: carrier.dial({ identity: options.identity, installation: options.installation, rendezvous: options.rendezvous, reach }),
          })),
      ),
  )
  return raceCarriers({
    direct,
    fallback: {
      kind: 'relay',
      headStart: headStarts.relay,
      dial: dialRelayCarrier({ socketUrl: `${options.relay.replace(/\/+$/, '')}/v1/rendezvous/${options.rendezvous}?role=client`, via: options.relay }),
    },
  })
}

/** One open relay channel with the handshake done: read the next record, send sealed ones, and the path they take. */
export const openChannel = Effect.fn('relay channel open')(function* (options: {
  readonly carrier: Carrier
  readonly rendezvous: string
  readonly installation: string
  readonly mode: PairingMode
  readonly pairing?: { readonly id: string; readonly secret: Uint8Array } | undefined
  /** Request mode: the door to ask at. It carries no secret, so the owner's decision is the admission. */
  readonly door?: string | undefined
  readonly rekeyEvery?: number | undefined
}) {
  const next = options.carrier.receive.pipe(
    Effect.mapError(error =>
      error._tag === 'CarrierMalformed'
        ? channelError('tampered', error.message)
        : channelError('handshake', `the relay channel closed while reading a record: ${error.reason}; connect again`),
    ),
  )
  const sendRaw = (record: Uint8Array) =>
    options.carrier
      .send(record)
      .pipe(Effect.mapError(error => channelError('handshake', `the relay channel closed while sending a record: ${error.message}; connect again`)))
  const start = yield* startClient({
    rendezvous: options.rendezvous,
    installationDid: options.installation,
    mode: options.mode,
    pairing: options.door === undefined ? options.pairing : { id: options.door, secret: new Uint8Array(0) },
    rekeyEvery: options.rekeyEvery,
    recordBytes: options.carrier.maxRecordBytes,
  })
  yield* sendRaw(start.hello)
  const session: SecureSession = yield* Effect.flatMap(next, start.finish)

  return {
    session,
    next: session.receive(next),
    send: (plaintext: Uint8Array) => session.send(plaintext, sendRaw),
    path: options.carrier.path,
  }
})

/**
 * Pairs this device from a link: a fresh device key, the pair-mode handshake (the link's one-time secret is mixed into
 * the keys, the installation's did is pinned), then the installation registers the device and returns its token.
 */

/**
 * The credentials to store, plus the match code to show once: the installation's owner compares theirs before the device
 * reaches anything (`devices.pair { confirm: true }`); a device paired without it is admitted at once and the code is
 * informational. The code is not a credential and is never stored with the credentials.
 */
type PairResult = DeviceCredentials & { readonly sas: string; readonly path: CarrierPath }

/**
 * The reach a winning path implies, for the credentials a device keeps: a LAN path names the `host:port` it won on, so a
 * resume can dial it again. iroh and the relay imply none here (an iroh endpoint is dialed by the installation's own did,
 * which the credentials already carry, and the relay is the fallback anyway).
 */
const reachesOfPath = (path: CarrierPath): ReadonlyArray<DirectReach> => (path.kind === 'lan' ? [{ kind: 'lan', addresses: [path.via] }] : [])

export const pairDevice = Effect.fn('relay device pair')(function* (options: {
  readonly link: PairingLink
  readonly name: string
  /** The key the device proves; default a fresh one. An installation pairing as a peer passes its own installation key. */
  readonly device?: KeyIdentity | undefined
  /** Called as soon as the handshake fixed the code, before the installation registers the device: it is what a person compares. */
  readonly onCode?: ((sas: string) => Effect.Effect<void>) | undefined
}) {
  const secret = Bytes.fromBase64Url(options.link.secret)
  if (secret === undefined) return yield* handshakeFailed('the pairing link secret is malformed; open the link again')
  const identities = yield* KeyIdentities
  const device = options.device ?? (yield* identities.generate)
  const channel = yield* openChannel({
    carrier: yield* dialRelayCarrier({
      socketUrl: `${options.link.relay.replace(/\/+$/, '')}/v1/rendezvous/${options.link.rendezvous}?role=client`,
      via: options.link.relay,
    }),
    rendezvous: options.link.rendezvous,
    installation: options.link.installation,
    mode: 'pair',
    pairing: { id: options.link.pairing, secret },
  })
  // The same code the installation's side of this transcript fixes, shown before it registers anything.
  if (options.onCode !== undefined) yield* options.onCode(yield* sasOf(channel.session.transcriptHash))
  const auth: ClientAuth = {
    _tag: 'Pair',
    device: device.did,
    name: options.name,
    sig: yield* device.sign(ChannelMessages.devicePayload(channel.session.transcriptHash)),
  }
  yield* channel.send(ChannelMessages.encode(ClientAuth, auth))
  const answer = yield* Effect.flatMap(channel.next, ChannelMessages.decode(HostAuth))
  if (answer._tag !== 'Paired') return yield* channelError('refused', answer._tag === 'Refused' ? answer.reason : 'unexpected answer')

  const credentials: PairResult = {
    relay: options.link.relay,
    rendezvous: options.link.rendezvous,
    installation: answer.installation,
    deviceId: answer.deviceId,
    name: options.name,
    seed: Base64Url.encode(device.seed),
    token: answer.token,
    sas: answer.sas,
    path: channel.path,
  }
  return credentials
}, Effect.scoped)

/**
 * Joins a `code` offer from its door: a fresh device key, a `request`-mode handshake (the installation's did pinned, no
 * pairing secret mixed in), the match code read off that handshake for its person to say out loud, then a wait for the
 * owner's decision. The device exists only once the owner approved, so an unapproved code admits nothing; the wait ends
 * when the door expires.
 */
export const pairByCode = Effect.fn('relay device pair by code')(function* (options: {
  readonly door: PairingDoor
  readonly name: string
  /** Called as soon as the handshake fixed the code, before the owner decides: it is what the joiner reads out. */
  readonly onCode?: ((sas: string) => Effect.Effect<void>) | undefined
  /** The direct carriers this side has (`RelayCarriers`); the door's reaches of other kinds are skipped. Default none: relay only. */
  readonly carriers?: ReadonlyArray<DirectCarrier> | undefined
  readonly headStarts?: HeadStarts | undefined
}) {
  const identities = yield* KeyIdentities
  const device = yield* identities.generate
  const channel = yield* openChannel({
    carrier: yield* dialInstallation({
      relay: options.door.relay,
      rendezvous: options.door.rendezvous,
      installation: options.door.installation,
      identity: device,
      reaches: options.door.direct ?? [],
      carriers: options.carriers ?? [],
      headStarts: options.headStarts,
    }),
    rendezvous: options.door.rendezvous,
    installation: options.door.installation,
    mode: 'request',
    door: options.door.door,
  })
  // Derived from this handshake alone, so a relay that terminates two handshakes makes the two screens read two codes.
  const sas = yield* sasOf(channel.session.transcriptHash)
  if (options.onCode !== undefined) yield* options.onCode(sas)
  const auth: ClientAuth = {
    _tag: 'Request',
    device: device.did,
    name: options.name,
    sig: yield* device.sign(ChannelMessages.devicePayload(channel.session.transcriptHash)),
  }
  yield* channel.send(ChannelMessages.encode(ClientAuth, auth))
  const left = options.door.expiresAt - (yield* Clock.currentTimeMillis)
  const answered = yield* Effect.flatMap(channel.next, ChannelMessages.decode(HostAuth)).pipe(Effect.timeoutOption(Duration.millis(Math.max(0, left))))
  if (Option.isNone(answered)) return yield* channelError('refused', 'the owner did not approve in time; ask for a fresh pairing code')
  const answer = answered.value
  if (answer._tag !== 'Paired') return yield* channelError('refused', answer._tag === 'Refused' ? answer.reason : 'unexpected answer')

  const credentials: PairResult = {
    relay: options.door.relay,
    rendezvous: options.door.rendezvous,
    installation: answer.installation,
    deviceId: answer.deviceId,
    name: options.name,
    seed: Base64Url.encode(device.seed),
    token: answer.token,
    sas: answer.sas,
    path: channel.path,
    // What a resume races first: the address this device reached the installation on, so the next connection skips the relay.
    reaches: reachesOfPath(channel.path),
  }
  return credentials
}, Effect.scoped)

/**
 * M58: asks for one thread from its relay link, with no invitation: a `request`-mode handshake with no door (the
 * installation's did pinned, no secret mixed in), the two words read off that handshake for its person to compare, then
 * a wait for the person who shares the thread. The thread and the name travel inside the channel only. Fails with the
 * installation's own words (`askRefusals`) when the thread takes no requests, the request is turned down or runs out;
 * approved, it answers the credentials of a guest of that thread and the thread to open.
 */
export const askForThread = Effect.fn('relay device ask for thread')(function* (options: {
  readonly link: ThreadLink
  readonly role: 'viewer' | 'commenter'
  readonly name: string
  /**
   * The phone's key; a fresh one by default. A phone that asks again keeps its key, so it holds one request per thread;
   * one already let in passes the seed it was let in with (M63), restored here.
   */
  readonly device?: KeyIdentity | Uint8Array | undefined
  /** Called once the handshake fixed the two words, before anyone decides: they are what the phone shows. */
  readonly onCode?: ((code: string) => Effect.Effect<void>) | undefined
  readonly headStarts?: HeadStarts | undefined
}) {
  const identities = yield* KeyIdentities
  const device =
    options.device === undefined
      ? yield* identities.generate
      : options.device instanceof Uint8Array
        ? yield* identities.restore(options.device)
        : options.device
  const channel = yield* openChannel({
    carrier: yield* dialInstallation({
      relay: options.link.relay,
      rendezvous: options.link.rendezvous,
      installation: options.link.installation,
      identity: device,
      reaches: [],
      carriers: [],
      headStarts: options.headStarts,
    }),
    rendezvous: options.link.rendezvous,
    installation: options.link.installation,
    mode: 'request',
  })
  // Derived from this handshake alone: a relay that terminated two handshakes would make the two screens read two codes.
  const code = yield* askCodeOf(channel.session.transcriptHash)
  if (options.onCode !== undefined) yield* options.onCode(code)
  const auth: ClientAuth = {
    _tag: 'Ask',
    device: device.did,
    name: options.name,
    sig: yield* device.sign(ChannelMessages.devicePayload(channel.session.transcriptHash)),
    thread: options.link.thread,
    role: options.role,
  }
  yield* channel.send(ChannelMessages.encode(ClientAuth, auth))
  // The installation ends the wait: an answer, its own expiry, or the channel closing when it goes away. A close is an
  // answer too (M63, D153): the request ended with the connection, so the phone reads that, not a transport error.
  const answer = yield* Effect.flatMap(channel.next.pipe(Effect.mapError(() => channelError('refused', askRefusals.stopped))), ChannelMessages.decode(HostAuth))
  if (answer._tag !== 'Paired') return yield* channelError('refused', answer._tag === 'Refused' ? answer.reason : 'unexpected answer')

  const credentials: PairResult & { readonly thread: string } = {
    relay: options.link.relay,
    rendezvous: options.link.rendezvous,
    installation: answer.installation,
    deviceId: answer.deviceId,
    name: options.name,
    seed: Base64Url.encode(device.seed),
    token: answer.token,
    sas: answer.sas,
    path: channel.path,
    reaches: reachesOfPath(channel.path),
    thread: options.link.thread,
  }
  return credentials
}, Effect.scoped)

type Listener = (event: Socket.WebSocketEvent) => void
type EventType = 'open' | 'message' | 'error' | 'close'

/**
 * A WebSocket that speaks the transport protocol to an installation behind a relay. To the transport client it is an
 * ordinary socket; underneath it dials the relay, runs the resume handshake with the device key, and seals every frame.
 * A `Refused` answer from the installation (revoked device) surfaces as the transport's own `Rejected` frame, so the
 * client fails with `Unauthenticated` and stops retrying instead of reconnecting forever.
 */
class RelayWebSocket implements Socket.WebSocketLike {
  readyState = 0
  readonly #listeners = new Map<EventType, Set<Listener>>()
  #outbound: Queue.Queue<string, Cause.Done> | undefined
  #refusal: string | undefined
  readonly #fiber: Fiber.Fiber<void, unknown>

  constructor(options: {
    readonly target: NonNullable<ReturnType<typeof parseRelayUrl>>
    readonly credentials: DeviceCredentials
    readonly underlying: Socket.WebSocketConstructor['Service']
    /** The direct carriers this side can dial (the LAN carrier, iroh). Default none: the resume takes the relay, as before. */
    readonly carriers?: ReadonlyArray<DirectCarrier> | undefined
    readonly headStarts?: HeadStarts | undefined
  }) {
    const emit = (type: EventType, event: Socket.WebSocketEvent) => this.#emit(type, event)
    const opened = () => this.#opened()
    const refuse = (reason: string) => {
      this.#refusal = reason
    }
    const attach = (outbound: Queue.Queue<string, Cause.Done>) => {
      this.#outbound = outbound
    }
    const program = Effect.gen(function* () {
      const identities = yield* KeyIdentities
      const seed = Bytes.fromBase64Url(options.credentials.seed)
      if (seed === undefined) return yield* handshakeFailed('the stored device key is malformed; pair this device again')
      const device = yield* identities.restore(seed)
      const channel = yield* openChannel({
        // The reach the credentials kept from the last connect is dialed first: a resumed thread on the same network
        // stays off the relay, and the relay is still there when the address went stale.
        carrier: yield* dialInstallation({
          relay: options.credentials.relay,
          rendezvous: options.target.rendezvous,
          installation: options.target.installation,
          identity: device,
          reaches: options.credentials.reaches ?? [],
          carriers: options.carriers ?? [],
          headStarts: options.headStarts,
        }),
        rendezvous: options.target.rendezvous,
        installation: options.target.installation,
        mode: 'resume',
      })
      yield* channel.send(
        ChannelMessages.encode(ClientAuth, {
          _tag: 'Resume',
          device: device.did,
          sig: yield* device.sign(ChannelMessages.devicePayload(channel.session.transcriptHash)),
        }),
      )
      const answer = yield* Effect.flatMap(channel.next, ChannelMessages.decode(HostAuth))
      if (answer._tag === 'Refused') {
        // Answered after the transport's Hello, like a server that refuses the token; the client then stops retrying.
        refuse(answer.reason)
        opened()
        return yield* Effect.never
      }
      if (answer._tag !== 'Resumed') return yield* handshakeFailed('unexpected answer to Resume')
      // audit-justified unbounded-queue: the transport client writes one frame per call it starts and stops at its own pending calls; the queue drains as fast as AES-GCM seals
      const outbound = yield* Queue.unbounded<string, Cause.Done>()
      attach(outbound)
      opened()
      yield* Queue.take(outbound).pipe(
        Effect.flatMap(text => channel.send(Bytes.fromText(text))),
        Effect.forever,
        Effect.forkScoped,
      )
      yield* channel.next.pipe(
        Effect.map(plaintext => emit('message', { type: 'message', data: Bytes.toText(plaintext) })),
        Effect.forever,
      )
    }).pipe(
      Effect.scoped,
      Effect.provideService(Socket.WebSocketConstructor, options.underlying),
      Effect.provide(relayCryptoLayer),
      Effect.onExit(exit => Effect.sync(() => this.#finished(exit))),
    )
    this.#fiber = Effect.runFork(program)
  }

  #emit(type: EventType, event: Socket.WebSocketEvent) {
    for (const listener of this.#listeners.get(type) ?? []) listener(event)
  }

  #opened() {
    this.readyState = 1
    this.#emit('open', { type: 'open' })
  }

  #finished(exit: Exit.Exit<unknown, unknown>) {
    if (this.readyState === 3) return
    const wasOpen = this.readyState === 1
    this.readyState = 3
    let code = this.#refusal === undefined ? 1000 : 4401
    let reason = ''
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause)
      if (Socket.isSocketError(error) && error.reason._tag === 'SocketCloseError') {
        code = error.reason.code
        reason = error.reason.closeReason ?? ''
      } else if (!Cause.hasInterruptsOnly(exit.cause)) {
        code = 4403
        reason = error instanceof Error ? error.message : 'relay channel failed'
        if (!wasOpen) this.#emit('error', { type: 'error', data: reason })
      }
    }
    this.#emit('close', { type: 'close', code, reason })
  }

  addEventListener(type: EventType, listener: Listener, options?: { readonly once?: boolean }) {
    const wrapped: Listener =
      options?.once === true
        ? event => {
            this.removeEventListener(type, wrapped)
            listener(event)
          }
        : listener
    const set = this.#listeners.get(type) ?? new Set()
    set.add(wrapped)
    this.#listeners.set(type, set)
  }

  removeEventListener(type: EventType, listener: Listener) {
    this.#listeners.get(type)?.delete(listener)
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    const refusal = this.#refusal
    if (refusal !== undefined) {
      queueMicrotask(() => this.#emit('message', { type: 'message', data: JSON.stringify({ _tag: 'Rejected', reason: refusal }) }))
      return
    }
    if (this.#outbound === undefined || this.readyState !== 1) throw new Error('the relay socket is not open')
    Queue.offerUnsafe(this.#outbound, typeof data === 'string' ? data : Bytes.toText(data))
  }

  close() {
    if (this.readyState >= 2) return
    this.readyState = 2
    Effect.runFork(Fiber.interrupt(this.#fiber))
  }
}

/**
 * A `Socket.WebSocketConstructor` that opens `relay://` and `relays://` URLs through the relay with these device
 * credentials and leaves every other URL to `underlying`. With it, `connect(transportUrlOf(credentials), { token })`
 * from `@notrecode/transport/client` works unchanged in a browser or in Node.
 */
const relayWebSocketConstructor = (options: {
  readonly credentials: DeviceCredentials
  readonly underlying: Socket.WebSocketConstructor['Service']
  readonly carriers?: ReadonlyArray<DirectCarrier> | undefined
  readonly headStarts?: HeadStarts | undefined
}): Socket.WebSocketConstructor['Service'] => {
  return (url, protocols) => {
    const target = parseRelayUrl(url)
    if (target === undefined) return options.underlying(url, protocols)
    if (target.rendezvous !== options.credentials.rendezvous || target.installation !== options.credentials.installation)
      throw new Error(`no device credentials for ${url}: open a pairing link from \`notre pair\` on this device, then connect again`)
    return new RelayWebSocket({
      target,
      credentials: options.credentials,
      underlying: options.underlying,
      carriers: options.carriers,
      headStarts: options.headStarts,
    })
  }
}

/** Replaces the `Socket.WebSocketConstructor` in context with one that also opens `relay://` URLs. */
const layerRelayWebSocket = (credentials: DeviceCredentials, options: RelaySocketOptions) =>
  Layer.effect(
    Socket.WebSocketConstructor,
    Effect.map(Effect.service(Socket.WebSocketConstructor), underlying =>
      relayWebSocketConstructor({ credentials, underlying, carriers: options.carriers, headStarts: options.headStarts }),
    ),
  )

/** How a device-side socket races the direct carriers before the relay; both default to the relay-only resume. */
export interface RelaySocketOptions {
  /** The carriers this side can dial (`RelayCarriers.current`): without one, the resume takes the relay as it always did. */
  readonly carriers?: ReadonlyArray<DirectCarrier> | undefined
  readonly headStarts?: HeadStarts | undefined
}

/**
 * Device-side sockets: `url` is the `relays://` transport URL of these credentials, `make` the `WebSocketConstructor`
 * that opens it, `layer` swaps it into context. `connect(RelaySocket.url(c), { token: c.token })` then works unchanged,
 * and races the reach the credentials kept before the relay when this side has a carrier for it.
 */
export const RelaySocket = {
  url: transportUrlOf,
  make: relayWebSocketConstructor,
  layer: (credentials: DeviceCredentials, options: RelaySocketOptions = {}) => layerRelayWebSocket(credentials, options),
}
