import type { KeyIdentity } from '@notrecode/federation/identity'
import { Context, Effect, Ref, Schema, type Scope } from 'effect'

/**
 * How the records of one end-to-end channel travel between a device and the installation, reported to both sides. The
 * relay reports the WebSocket URL it fronts; the LAN and iroh carriers of the path ladder report their own kind.
 */
export const CarrierPath = Schema.Struct({
  /** The transport family: the relay's WebSocket, a LAN WebSocket, or iroh direct / through an iroh relay. */
  kind: Schema.Literals(['relay', 'lan', 'iroh-direct', 'iroh-relayed']),
  /** Where the records transit, such as `wss://relay.example.com`; what a person reads to know the path. */
  via: Schema.String,
})
export type CarrierPath = typeof CarrierPath.Type

/** The words both screens print for a path: `direct (iroh) 192.168.1.4:51820`, `via n0 relay …`, `via wss://relay.example.com`. */
export const describeCarrierPath = (path: CarrierPath): string => {
  switch (path.kind) {
    case 'lan':
      return `direct (LAN) ${path.via}`
    case 'iroh-direct':
      return `direct (iroh) ${path.via}`
    case 'iroh-relayed':
      return `via iroh relay ${path.via}`
    case 'relay':
      return `via ${path.via}`
  }
}

/** Each carrier failure has one recovery path; a construction site may name a more precise one. */
const hint = (text: string) => Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed(text)))

/** The carrier ended: no more records, and the code its peer or transport closed it with. */
export class CarrierClosed extends Schema.TaggedError<CarrierClosed>()('CarrierClosed', {
  code: Schema.Number,
  reason: Schema.String,
  hint: hint('Reconnect: the path ladder dials the next carrier, and the relay serves every device meanwhile.'),
}) {}

/** The carrier delivered something that is not a record of the end-to-end channel. */
export class CarrierMalformed extends Schema.TaggedError<CarrierMalformed>()('CarrierMalformed', {
  message: Schema.String,
  hint: hint('Reconnect on the next call: if it keeps happening, run the same notrecode version on the device and the installation.'),
}) {}

/** A record the carrier could not hand to its peer. */
export class CarrierWriteFailed extends Schema.TaggedError<CarrierWriteFailed>()('CarrierWriteFailed', {
  message: Schema.String,
  hint: hint('Retry the call; `notre relay status` shows the path in use, and the ladder falls back to the relay on the next connection.'),
}) {}

/**
 * One open carrier: opaque records to and from one peer, plus the path both sides show. The end-to-end channel
 * (`channel.ts`) runs unchanged over any carrier; the relay WebSocket is the first implementation (`client.ts` dials
 * it, `host.ts` serves one per device). A carrier never sees a key, a token or a plaintext frame.
 */
export interface Carrier {
  readonly path: CarrierPath
  /** The largest record this carrier takes; the channel splits a longer message. Default: the channel's own 512 KiB. */
  readonly maxRecordBytes?: number | undefined
  /** Releases an accepted carrier when its host finishes serving it. */
  readonly close?: Effect.Effect<void>
  /** The next record from the peer, or why the carrier ended. */
  readonly receive: Effect.Effect<Uint8Array, CarrierClosed | CarrierMalformed>
  /** Hands one record to the peer. */
  readonly send: (record: Uint8Array) => Effect.Effect<void, CarrierWriteFailed>
}

/**
 * Where a joiner can reach an installation without the relay: the kind of direct carrier and the addresses it bound.
 * An iroh reach is dialed by the installation's did (its key is the endpoint id), so the reach carries no identity of
 * its own; `relayUrl` is the iroh relay that coordinates hole punching, absent when `iroh.relays: []`.
 */
export const DirectReach = Schema.Struct({
  kind: Schema.Literals(['lan', 'iroh']),
  addresses: Schema.Array(Schema.String),
  relayUrl: Schema.optionalKey(Schema.String),
})
export type DirectReach = typeof DirectReach.Type

/** This platform has no such carrier (no iroh prebuild on Intel Macs): the race skips it and the relay path still works. */
export class CarrierUnavailable extends Schema.TaggedError<CarrierUnavailable>()('CarrierUnavailable', {
  kind: Schema.Literals(['lan', 'iroh']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A direct carrier could not bind, dial or accept. The race reads it as a lost candidate; alone it carries its next step. */
export class CarrierDialFailed extends Schema.TaggedError<CarrierDialFailed>()('CarrierDialFailed', {
  kind: Schema.Literals(['lan', 'iroh']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One open direct listener: what to put in an offer, and the next peer that connected through it. */
interface DirectListening {
  readonly reach: DirectReach
  readonly accept: Effect.Effect<Carrier, CarrierDialFailed>
}

/**
 * A carrier beside the relay that a plugin contributes (`carrier-iroh`): the installation listens on it while it serves,
 * and a joiner dials it from the reach an offer carries. The end-to-end channel runs over it unchanged, so it never
 * holds a key, a token or a plaintext frame.
 */
export interface DirectCarrier {
  readonly kind: DirectReach['kind']
  readonly listen: (options: {
    readonly identity: KeyIdentity
    readonly rendezvous: string
  }) => Effect.Effect<DirectListening, CarrierUnavailable | CarrierDialFailed, Scope.Scope>
  readonly dial: (options: {
    readonly identity: KeyIdentity
    /** The installation's did: the key an iroh endpoint id is. */
    readonly installation: string
    readonly rendezvous: string
    readonly reach: DirectReach
  }) => Effect.Effect<Carrier, CarrierUnavailable | CarrierDialFailed, Scope.Scope>
}

export interface RelayCarriersShape {
  /** The direct carriers registered now, in registration order. Read per offer, serve and join, so enabling one applies to the next. */
  readonly current: Effect.Effect<ReadonlyArray<DirectCarrier>>
  /** Adds a carrier for as long as the caller's scope lives: a plugin registers in its setup and is gone with its generation. */
  readonly register: (carrier: DirectCarrier) => Effect.Effect<void, never, Scope.Scope>
}

/**
 * Where a carrier plugin hands its carrier to the relay. A composition root provides it (the runtime does, empty by
 * default); without it the relay knows only its own WebSocket path and nothing changes.
 */
export class RelayCarriers extends Context.Service<RelayCarriers, RelayCarriersShape>()('notrecode/relay/RelayCarriers') {}

export const makeRelayCarriers: Effect.Effect<RelayCarriersShape> = Effect.map(Ref.make<ReadonlyArray<DirectCarrier>>([]), registered => ({
  current: Ref.get(registered),
  register: carrier =>
    Effect.acquireRelease(
      Ref.update(registered, all => [...all, carrier]),
      () => Ref.update(registered, all => all.filter(each => each !== carrier)),
    ),
}))
