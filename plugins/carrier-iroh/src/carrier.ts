import type { KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { type Carrier, CarrierClosed, type CarrierPath, CarrierWriteFailed } from '@notrecode/runtime-contracts/relay-carrier'
import type { BiStream, Connection } from '@number0/iroh'
import { Context, Effect, Layer, Semaphore, type Scope } from 'effect'
import { type IrohOptions, type IrohRelaySetting, bindAddressOf, relaySettingOf } from './config.ts'
import { IrohEndpoints, carrierAlpnBytes } from './endpoint.ts'
import { IrohCarrierFailed, IrohUnavailable } from './errors.ts'
import { endpointBytesOfDid } from './identity.ts'
import { type Iroh, loadIroh } from './native.ts'

/**
 * The iroh carrier of the path ladder: one QUIC connection, one bi-stream, records framed with a 2-byte big-endian
 * length (the framing the iroh PoC proved and opencode uses). The end-to-end channel (`@notrecode/relay`'s
 * `channel.ts`) runs unchanged over it, so iroh's QUIC-TLS is an extra layer and never the trust anchor: the device pins
 * the installation's did exactly as it does over the relay.
 *
 * The binding is the installation's Ed25519 seed, unchanged: the endpoint id a peer dials is the key its `did:key`
 * embeds, so a reach carries the did and no second identity exists. The path is read from `connection.paths()` once the
 * connection is open: `iroh-relayed` through an iroh relay, `iroh-direct` on a hole-punched or address-known path. iroh
 * upgrades a relayed path to a direct one natively; the channel never re-handshakes for it.
 */

/** One record's length header: the channel's records are handshake JSON and sealed frames, far under 64 KiB. */
const frameBytes = 2

/** The largest record the 2-byte header can frame. */
export const maxRecordBytes = 65_535

const unavailable = new IrohUnavailable({
  message: 'iroh has no prebuilt binding on this platform (there is none for Intel Macs)',
  hint: 'Leave `plugins.builtin.carrier-iroh` off here: the path ladder falls back to LAN direct, then the installation relay.',
})

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const acceptHint = 'Start a new session: the endpoint closed while waiting, or the host stopped. The path ladder falls back to LAN direct and the relay.'

const dialHint = (relays: IrohRelaySetting) =>
  relays === 'off'
    ? '`iroh.relays: []` disables n0: give the reach the peer addresses it bound, or name a relay in `iroh.relays`.'
    : 'Check that the other installation is listening and that `iroh.relays` names a reachable relay; the path ladder falls back to LAN direct and the relay.'

/** What a peer needs to dial this endpoint: the did (whose key is the endpoint id) and where to reach it. */
export interface IrohReach {
  readonly did: string
  /** The endpoint id in iroh's base32 form, for a ticket or a log line. */
  readonly endpoint: string
  /** Bound `host:port` addresses: all a relay-less offer can carry. */
  readonly addresses: ReadonlyArray<string>
  /** The home relay a dialer can use once one exists; `null` when relays are off. */
  readonly relayUrl: string | null
}

interface IrohListening {
  readonly reach: IrohReach
  /** Resolves with the next peer's carrier: one connection, one bi-stream. */
  readonly accept: Effect.Effect<Carrier, IrohCarrierFailed>
}

export interface IrohCarriers {
  readonly settings: { readonly relays: IrohRelaySetting; readonly bindAddr: string }
  /** Whether the binding loaded on this platform; false means `listen` and `dial` fail with `IrohUnavailable`. */
  readonly available: Effect.Effect<boolean>
  /** Binds an endpoint and answers its reach before waiting for a peer, so the host can hand the reach over first. */
  readonly listen: (options: { readonly identity: KeyIdentity }) => Effect.Effect<IrohListening, IrohUnavailable | IrohCarrierFailed, Scope.Scope>
  /** Dials the endpoint id behind a peer's did:key, through the addresses or relay URL its offer carried. */
  readonly dial: (options: {
    readonly identity: KeyIdentity
    readonly did: string
    readonly addresses?: ReadonlyArray<string> | undefined
    readonly relayUrl?: string | undefined
  }) => Effect.Effect<Carrier, IrohUnavailable | IrohCarrierFailed, Scope.Scope>
}

/** What a consumer reads to pick iroh as a path; absent from the context when the opt-in plugin is off. */
export class IrohCarrier extends Context.Service<IrohCarrier, IrohCarriers>()('notrecode/carrier-iroh/IrohCarrier') {}

export interface IrohCarrierOptions {
  readonly settings?: IrohOptions
  /** The binding, for a compiled target or a test; default `loadIroh` of `native.ts`. */
  readonly load?: (() => Promise<Iroh | undefined>) | undefined
}

const failed = (what: string, cause: unknown, hint: string) => new IrohCarrierFailed({ message: `${what}: ${describe(cause)}`, hint })

/** The selected path once the connection is open; both sides read their own, so both screens can show it. */
const pathOf = (connection: Connection): Effect.Effect<CarrierPath, IrohCarrierFailed> => {
  const paths = connection.paths()
  const selected = paths.find(path => path.isSelected) ?? paths[0]
  if (selected === undefined)
    return Effect.fail(
      new IrohCarrierFailed({
        message: 'the iroh connection reported no path',
        hint: 'Retry the dial; the path ladder falls back to LAN direct and the relay.',
      }),
    )
  return Effect.succeed({ kind: selected.isRelay ? 'iroh-relayed' : 'iroh-direct', via: selected.remoteAddr })
}

/**
 * A carrier over one bi-stream: framed reads on demand, framed writes serialized, the path both sides report. The stream
 * is opened lazily because QUIC only creates it for the peer when the first frame arrives: the dialing side's first
 * `send` opens it, which is what makes the accepting side's `acceptBi` resolve. The end-to-end channel writes its hello
 * before reading anything, so neither side waits on a stream that does not exist yet.
 */
const carrierOf = Effect.fn('carrier of')(function* (options: {
  readonly connection: Connection
  readonly stream: Effect.Effect<BiStream, IrohCarrierFailed>
}): Effect.fn.Return<Carrier, IrohCarrierFailed> {
  const path = yield* pathOf(options.connection)
  const openedStream = yield* Effect.cached(options.stream)

  const reading = Semaphore.makeUnsafe(1)
  const writing = Semaphore.makeUnsafe(1)
  const readExactly = (size: number) =>
    Effect.gen(function* () {
      const opened = yield* openedStream.pipe(
        Effect.mapError(error => new CarrierClosed({ code: 1000, reason: `the iroh bi-stream did not open: ${error.message}` })),
      )
      return yield* Effect.tryPromise({
        try: async () => Uint8Array.from(await opened.recv.readExact(size)),
        catch: cause => new CarrierClosed({ code: 1000, reason: `the iroh connection ended while reading: ${describe(cause)}` }),
      })
    })
  const receive = reading.withPermits(1)(
    Effect.gen(function* () {
      const header = yield* readExactly(frameBytes)
      const size = new DataView(header.buffer, header.byteOffset, frameBytes).getUint16(0, false)
      if (size === 0) return new Uint8Array(0)
      return yield* readExactly(size)
    }),
  )
  const send = (record: Uint8Array) =>
    writing.withPermits(1)(
      Effect.gen(function* () {
        if (record.length > maxRecordBytes)
          return yield* new CarrierWriteFailed({ message: `a ${record.length}-byte record exceeds the 2-byte frame (${maxRecordBytes} bytes)` })
        const frame = new Uint8Array(frameBytes + record.length)
        new DataView(frame.buffer).setUint16(0, record.length, false)
        frame.set(record, frameBytes)
        const opened = yield* openedStream.pipe(
          Effect.mapError(error => new CarrierWriteFailed({ message: `the iroh bi-stream did not open: ${error.message}` })),
        )
        yield* Effect.tryPromise({
          try: () => opened.send.writeAll(Array.from(frame)),
          catch: cause => new CarrierWriteFailed({ message: `the iroh stream did not take the record: ${describe(cause)}` }),
        })
      }),
    )
  return { path, maxRecordBytes, receive, send }
})

export const makeIrohCarrier = (options: IrohCarrierOptions = {}): IrohCarriers => {
  const settings = { relays: relaySettingOf(options.settings ?? {}), bindAddr: bindAddressOf(options.settings ?? {}) }
  const load = options.load ?? loadIroh
  /** The binding, or `IrohUnavailable`: a prebuild that throws while loading means this platform has none either. */
  const binding = Effect.tryPromise({
    try: load,
    catch: cause =>
      new IrohUnavailable({
        message: `iroh's binding threw while loading on this platform: ${describe(cause)}`,
        hint: unavailable.hint,
      }),
  })
  const required = Effect.gen(function* () {
    const iroh = yield* binding
    if (iroh === undefined) return yield* unavailable

    return iroh
  })

  return {
    settings,
    available: binding.pipe(
      Effect.map(iroh => iroh !== undefined),
      Effect.catchTag('IrohUnavailable', () => Effect.succeed(false)),
    ),
    listen: input =>
      Effect.gen(function* () {
        const iroh = yield* required
        const bound = yield* IrohEndpoints.bind({ iroh, identity: input.identity, settings: options.settings ?? {} })

        const reach: IrohReach = {
          did: input.identity.did,
          endpoint: bound.endpoint.id().toString(),
          addresses: IrohEndpoints.dialableAddresses(bound.endpoint),
          relayUrl: bound.endpoint.addr().relayUrl(),
        }
        const accept = Effect.gen(function* () {
          const incoming = yield* Effect.tryPromise({
            try: () => bound.endpoint.acceptNext(),
            catch: cause => failed('iroh could not accept a connection', cause, acceptHint),
          })
          if (incoming === null) return yield* new IrohCarrierFailed({ message: 'the iroh endpoint closed before the other side connected', hint: acceptHint })
          const connection = yield* Effect.tryPromise({
            try: async () => (await incoming.accept()).connect(),
            catch: cause => failed('iroh refused the incoming connection', cause, acceptHint),
          })
          return yield* carrierOf({
            connection,
            stream: Effect.tryPromise({
              try: () => connection.acceptBi(),
              catch: cause => failed('the iroh connection opened no bi-stream', cause, acceptHint),
            }),
          })
        })
        return { reach, accept }
      }),
    dial: input =>
      Effect.gen(function* () {
        const iroh = yield* required
        const peer = endpointBytesOfDid(input.did)
        if (peer === undefined)
          return yield* new IrohCarrierFailed({
            message: `${input.did} is not the did:key of an installation`,
            hint: 'Dial with the did:key the offer lists; `pairing.methods` shows how this installation pairs.',
          })
        const bound = yield* IrohEndpoints.bind({ iroh, identity: input.identity, settings: options.settings ?? {} })
        const address = new iroh.EndpointAddr(
          iroh.EndpointId.fromBytes(Array.from(peer)),
          input.relayUrl ?? null,
          input.addresses === undefined ? null : [...input.addresses],
        )
        const connection = yield* Effect.tryPromise({
          try: () => bound.endpoint.connect(address, [...carrierAlpnBytes]),
          catch: cause => failed('iroh could not reach the peer', cause, dialHint(settings.relays)),
        })
        return yield* carrierOf({
          connection,
          stream: Effect.tryPromise({
            try: () => connection.openBi(),
            catch: cause => failed('the iroh connection opened no bi-stream', cause, dialHint(settings.relays)),
          }),
        })
      }),
  }
}

/** The opt-in capability: consumers read `IrohCarrier` from the context and fall back when it is absent. */
export const irohCarrierLayer = (options: IrohCarrierOptions = {}): Layer.Layer<IrohCarrier> => Layer.succeed(IrohCarrier, makeIrohCarrier(options))
