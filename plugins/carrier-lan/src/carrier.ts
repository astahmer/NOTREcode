import { KeyIdentities, type KeyIdentity } from '@notrecode/federation/identity'
import { Host } from '@notrecode/host'
import { CarrierDialFailed, CarrierMalformed, CarrierWriteFailed, type Carrier, type CarrierPath } from '@notrecode/relay/carrier'
import { Effect, Exit, Layer, Option, Queue, Ref, Schema, Scope } from 'effect'
import { SecureRandom, Signature } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { Socket } from 'effect/socket'
import { openBytes, type SocketBytes } from './bytes.ts'
import { LanSettings, type LanOptions } from './config.ts'
import { frameRecord, framedLength, headerBytes, maxRecordBytes } from './framing.ts'
import { Challenge, prefacePayload, Proof } from './preface.ts'

/**
 * The LAN carrier of the path ladder: one TCP connection between two installations on the same local network, carrying the
 * same opaque records the relay carries. The end-to-end channel (`@notrecode/relay`'s `channel.ts`) runs unchanged over it,
 * so what crosses the network is ciphertext: the LAN path changes the latency, never the trust.
 *
 * A peer is found through the existing signalling, with no multicast. `listen` binds a port and answers a reach that lists
 * the local addresses of the machine; the relay's offer (or a portal link) carries those addresses to the paired other
 * side, which dials them, each with a short timeout, while the relay stays the fallback.
 *
 * The listener signs the dialer's fresh challenge with the installation identity pinned in the offer. The dialer needs
 * only its public DID. The encrypted relay channel still authenticates the device and enforces the owner's approval.
 */

const prefaceLimit = 1_024
const perAddressPrefaceLimit = 4
const encodeChallenge = Schema.encodeSync(Schema.fromJsonString(Challenge))
const decodeChallenge = Schema.decodeUnknownOption(Schema.fromJsonString(Challenge))
const encodeProof = Schema.encodeSync(Schema.fromJsonString(Proof))
const decodeProof = Schema.decodeUnknownOption(Schema.fromJsonString(Proof))

type ListeningIdentity = { readonly identity: Pick<KeyIdentity, 'did' | 'sign'>; readonly rendezvous: string }
type DialTarget = { readonly installation: string; readonly rendezvous: string; readonly reach: LanReach }

const hint = 'Check that both machines are on the same network and that `carrier-lan.bindAddr` is reachable there; the path ladder falls back to the relay.'

const refused = (message: string, why = hint) => new CarrierDialFailed({ kind: 'lan', message, hint: why })

const malformed = (message: string) => new CarrierMalformed({ message: `${message}; the path ladder falls back to the relay on the next connection` })

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const utf8 = new TextEncoder()
const fromUtf8 = new TextDecoder()

/** A fresh nonce per connection: the runtime's random source, encoded. */
const nonceOf = Effect.flatMap(SecureRandom.SecureRandom, random => Effect.map(random.randomBytes(16), Base64Url.encode))
const dialCrypto = KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))

const concat = (left: Uint8Array, right: Uint8Array) => {
  if (left.length === 0) return right
  if (right.length === 0) return left
  const out = new Uint8Array(left.length + right.length)
  out.set(left, 0)
  out.set(right, left.length)
  return out
}

/** Reads whole JSON lines off a socket's bytes, keeping what followed the last one for the records that come next. */
const lineReader = Effect.fn('line reader')(function* (bytes: SocketBytes) {
  const pull = bytes.pull
  const empty: Uint8Array = new Uint8Array(0)
  const pending = yield* Ref.make(empty)

  const read = Effect.gen(function* () {
    while (true) {
      const buffered = yield* Ref.get(pending)
      const end = buffered.indexOf(0x0a)
      if (end > prefaceLimit || (end === -1 && buffered.length > prefaceLimit)) return yield* refused('a LAN preface line was too long')
      if (end !== -1) {
        yield* Ref.set(pending, buffered.subarray(end + 1))
        return fromUtf8.decode(buffered.subarray(0, end))
      }
      const chunk = yield* pull.pipe(Effect.mapError(() => refused('the LAN peer closed during the preface')))
      yield* Ref.set(pending, concat(buffered, chunk))
    }
  })
  return { read, pending, bytes }
})

/** A `Carrier` over one proven socket: records framed with their 2-byte length, writes serialized, the path both report. */
const carrierOn = Effect.fn('carrier on')(function* (options: {
  readonly path: CarrierPath
  readonly socket: Socket.Socket
  readonly bytes: SocketBytes
  readonly pending: Uint8Array
}) {
  const pull = options.bytes.pull
  const writer = yield* options.socket.writer
  const remaining: Uint8Array = options.pending
  const buffer = yield* Ref.make(remaining)

  const receive = Effect.gen(function* () {
    while (true) {
      const buffered = yield* Ref.get(buffer)
      if (buffered.length >= headerBytes) {
        const length = framedLength(buffered)
        if (buffered.length >= headerBytes + length) {
          yield* Ref.set(buffer, buffered.subarray(headerBytes + length))
          return buffered.subarray(headerBytes, headerBytes + length)
        }
      }
      const chunk = yield* pull.pipe(Effect.mapError(cause => malformed(`the LAN connection to ${options.path.via} ended: ${describe(cause)}`)))
      yield* Ref.set(buffer, concat(buffered, chunk))
    }
  })
  const send = (record: Uint8Array) =>
    record.length > maxRecordBytes
      ? Effect.fail(new CarrierWriteFailed({ message: `a ${record.length}-byte record exceeds the 2-byte frame (${maxRecordBytes} bytes)` }))
      : writer
          .write(frameRecord(record))
          .pipe(
            Effect.mapError(
              cause => new CarrierWriteFailed({ message: `the LAN connection to ${options.path.via} did not take the record: ${describe(cause)}` }),
            ),
          )
  return { path: options.path, maxRecordBytes, receive, send } satisfies Carrier
})

interface LanReach {
  /** `host:port` candidates a peer on this network dials, richest first. */
  readonly addresses: ReadonlyArray<string>
}

/**
 * A listener once it is bound: the address a peer can reach it at, and the accept that answers the next peer that proves
 * the key. Bounded so the socket-server implementation never leaks into a caller.
 */
interface LanListener {
  readonly reach: LanReach
  readonly accept: Effect.Effect<Carrier>
}

export interface LanCarriers {
  readonly settings: { readonly bindAddr: string; readonly dialTimeoutMs: number }
  /** Binds the listener for the caller's scope and answers where a peer can reach it, before waiting for one. */
  readonly listen: (options: ListeningIdentity) => Effect.Effect<LanListener, CarrierDialFailed, Scope.Scope>
  /**
   * Dials one reach: every address at once, the first that answers and proves the installation's key wins, and no
   * candidate past `dialTimeoutMs`. Fails with the recovery path, never a socket error.
   */
  readonly dial: (options: DialTarget) => Effect.Effect<Carrier, CarrierDialFailed, Scope.Scope>
}

/**
 * The addresses a peer on this network dials: loopback first (two installations on one machine, and the only candidate a
 * loopback bind answers), then every other IPv4 address of the machine, then its internal IPv6 ones when asked for. A
 * candidate that does not answer costs the dial timeout and nothing else.
 */
const LanReaches = {
  addressesOf: (options: {
    readonly bound: string
    readonly port: number
    readonly hostnames: boolean
    readonly listing: ReadonlyArray<{ readonly address: string; readonly family: string; readonly internal: boolean }>
  }) => {
    const dialable = (address: string) => (address.includes(':') ? `[${address}]:${options.port}` : `${address}:${options.port}`)
    const wildcard = options.bound === '0.0.0.0' || options.bound === '::'
    const named = !wildcard && (options.bound.startsWith('127.') || options.bound === '::1' || options.listing.some(entry => entry.address === options.bound))
    const ipv4 = options.listing.filter(entry => entry.family === 'IPv4' && !entry.internal).map(entry => dialable(entry.address))
    const ipv6 = options.hostnames ? options.listing.filter(entry => entry.family === 'IPv6' && entry.internal).map(entry => dialable(entry.address)) : []
    if (!wildcard) return named ? [dialable(options.bound)] : []
    return [...new Set([dialable('127.0.0.1'), ...ipv4, ...ipv6])]
  },
}

const reachAddresses = LanReaches.addressesOf

/** Everything the listener's socket server needs that does not depend on a per-call input. */
const bound = (options: LanOptions) => {
  const bindAddr = LanSettings.bindAddressOf(options)
  const at = bindAddr.lastIndexOf(':')
  return {
    bindAddr,
    host: bindAddr.slice(0, at) || '0.0.0.0',
    port: Number(bindAddr.slice(at + 1)),
    timeout: LanSettings.dialTimeoutOf(options),
    hostnames: LanSettings.hostnamesOf(options),
  }
}

/**
 * Binds the listener and serves every connection that proves the installation key; it lives as long as the caller's
 * scope. Each connection is served in a scope of its own: the serve loop asks for the next peer at once, while the one it
 * handed over keeps its socket until its channel ends.
 */
const listenOn = (settings: ReturnType<typeof bound>) => (input: ListeningIdentity) =>
  Effect.gen(function* () {
    const accepted = yield* Queue.dropping<Carrier>(16)
    const pendingByAddress = new Map<string, number>()
    const server = yield* NodeSocketServer.make({ host: settings.host, port: settings.port }).pipe(
      Effect.mapError(cause =>
        refused(
          `the LAN listener did not bind ${settings.bindAddr}: ${describe(cause)}`,
          'Choose an address this machine has as `carrier-lan.bindAddr` (`127.0.0.1:0` for loopback only); the path ladder falls back to the relay.',
        ),
      ),
    )
    const address = server.address
    if (address._tag !== 'InetAddressV4' && address._tag !== 'InetAddressV6')
      return yield* Effect.fail(refused('the LAN listener bound no internet address', 'Leave `carrier-lan.bindAddr` unset so it binds every interface.'))
    const host = yield* Host
    const listing = yield* host.networkAddresses
    const reach = { addresses: reachAddresses({ bound: address.address.toString(), port: address.port, hostnames: settings.hostnames, listing }) }
    yield* server
      .run(socket =>
        Effect.gen(function* () {
          const connection = yield* Effect.serviceOption(NodeSocket.NetSocket)
          if (Option.isNone(connection)) return yield* Effect.die(refused('the LAN socket server did not provide its TCP connection'))
          const net = connection.value
          const source = net.remoteAddress
          return yield* Effect.gen(function* () {
            if (source === undefined) return yield* refused('the LAN peer has no source address')
            const bytes = yield* Effect.acquireUseRelease(
              Effect.sync(() => {
                const count = pendingByAddress.get(source) ?? 0
                if (count >= perAddressPrefaceLimit) return false
                pendingByAddress.set(source, count + 1)
                return true
              }),
              slot =>
                slot
                  ? acceptPreface({ socket, input, reach }).pipe(
                      Effect.timeoutOrElse({ duration: settings.timeout, orElse: () => Effect.fail(refused('the LAN peer did not finish its preface')) }),
                    )
                  : Effect.fail(refused('too many LAN prefaces from one address')),
              slot =>
                Effect.sync(() => {
                  if (!slot) return
                  const count = pendingByAddress.get(source) ?? 0
                  if (count <= 1) pendingByAddress.delete(source)
                  else pendingByAddress.set(source, count - 1)
                }),
            )
            const carrier: Carrier = { ...bytes.carrier, close: Effect.sync(() => net.destroy()).pipe(Effect.asVoid) }
            if (!(yield* Queue.offer(accepted, carrier))) return yield* refused('the LAN listener is busy')
            yield* bytes.closed
          }).pipe(
            Effect.scoped,
            Effect.ensuring(
              Effect.sync(() => {
                net.destroy()
              }),
            ),
            Effect.catchTags({
              CarrierDialFailed: error => Effect.logDebug('lan carrier peer refused', error.message),
              SocketError: error => Effect.logDebug('lan carrier socket closed', error.reason._tag),
            }),
          )
        }),
      )
      .pipe(Effect.forkScoped)

    return { reach, accept: Queue.take(accepted) }
  })

const acceptPreface = Effect.fn('lan preface accept')(function* (options: {
  readonly socket: Socket.Socket
  readonly input: ListeningIdentity
  readonly reach: LanReach
}) {
  const bytes = yield* openBytes(options.socket)
  const lines = yield* lineReader(bytes)
  const challenge = decodeChallenge(yield* lines.read)
  if (Option.isNone(challenge) || !options.reach.addresses.includes(challenge.value.address))
    return yield* refused('the LAN peer asked for an address this listener did not advertise')
  const signature = yield* options.input.identity.sign(
    prefacePayload({ installation: options.input.identity.did, rendezvous: options.input.rendezvous, challenge: challenge.value }),
  )
  const writer = yield* options.socket.writer
  yield* writer.write(utf8.encode(`${encodeProof({ signature })}\n`))
  const carrier = yield* carrierOn({
    path: { kind: 'lan', via: challenge.value.address },
    socket: options.socket,
    bytes,
    pending: yield* Ref.get(lines.pending),
  })

  return { carrier, closed: bytes.closed }
})

/** Dials every candidate at once; the first that answers and proves the key wins, the rest are interrupted. */
const dialOne = (options: DialTarget & { readonly timeout: number }) => (address: string) =>
  Effect.gen(function* () {
    const socket = yield* NodeSocket.makeNet({ host: addressHost(address), port: addressPort(address), openTimeout: options.timeout }).pipe(
      Effect.mapError(cause => refused(`the LAN address ${address} did not answer: ${describe(cause)}`)),
    )
    const lines = yield* lineReader(yield* openBytes(socket))
    const challenge = { nonce: yield* nonceOf, address }
    const writer = yield* socket.writer
    yield* writer.write(utf8.encode(`${encodeChallenge(challenge)}\n`)).pipe(Effect.mapError(() => refused(`could not send the LAN challenge to ${address}`)))
    const proof = decodeProof(yield* lines.read)
    const identities = yield* KeyIdentities
    const payload = prefacePayload({ installation: options.installation, rendezvous: options.rendezvous, challenge })
    if (Option.isNone(proof) || !(yield* identities.verify({ did: options.installation, signature: proof.value.signature, payload })))
      return yield* refused(`the LAN address ${address} did not prove the installation's key`)
    return yield* carrierOn({ path: { kind: 'lan', via: address }, socket, bytes: lines.bytes, pending: yield* Ref.get(lines.pending) })
  }).pipe(Effect.catchTag('SocketError', () => Effect.fail(refused(`the LAN socket to ${address} closed during setup`))))

/** Each address gets its own scope so its socket closes when the attempt fails or loses. */
const dialOn = (timeout: number) => (options: DialTarget) =>
  Effect.gen(function* () {
    const candidates = options.reach.addresses.slice(0, 8)
    if (candidates.length === 0) return yield* refused('the LAN reach lists no address')
    const outer = yield* Effect.scope
    const dial = dialOne({ ...options, timeout })
    return yield* Effect.raceAll(
      candidates.map(address =>
        Effect.uninterruptibleMask(restore =>
          Effect.gen(function* () {
            const scope = yield* Scope.fork(outer, 'sequential')
            return yield* restore(Scope.provide(dial(address), scope)).pipe(
              Effect.onExit(exit => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit))),
            )
          }),
        ),
      ),
    ).pipe(
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(refused(`no LAN address answered within ${timeout} ms`)) }),
      Effect.provide(dialCrypto),
    )
  })

export const makeLanCarrier = (options: LanOptions = {}): LanCarriers => {
  const settings = bound(options)
  return {
    settings: { bindAddr: settings.bindAddr, dialTimeoutMs: settings.timeout },
    listen: listenOn(settings),
    dial: dialOn(settings.timeout),
  }
}

/** `host:port` split back for a dial: IPv6 arrives bracketed. */
const addressHost = (address: string) => (address.startsWith('[') ? address.slice(1, address.indexOf(']')) : address.slice(0, address.lastIndexOf(':')))
const addressPort = (address: string) => Number(address.slice(address.lastIndexOf(':') + 1))
