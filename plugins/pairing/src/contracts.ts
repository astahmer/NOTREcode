import { defineOperation } from '@notrecode/kernel/operation'
import { Context, Effect, Schema } from 'effect'

/**
 * Pairing: how a person (and their agent) becomes a scoped, expiring, consented device of another installation, and how
 * the owner of that installation sees the request, compares the code and lets it in.
 *
 * This plugin holds the contracts and no method. A method is a carrier of the offer — a one-time link, a reusable door
 * that presents a code, a helper-minted one-liner — and each one is contributed by the plugin that can run it: `link` and
 * `code` by the relay, `invite` by assist. A method plugin appends its row with a `finalize` on `pairing.methods` (like
 * `runs.kinds`) and implements the method-scoped operations with an `impl` matched on its id (`match: { keys: [id] }`,
 * like `pools.rank` per policy), so adding a method never touches the kernel or this plugin.
 *
 * The device itself is not this plugin's business: every method ends in `devices.pair`'s registry, and the expiry,
 * scope and approval of a device stay where x-device-scopes put them.
 */

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Positive = Schema.Int.check(Schema.isGreaterThan(0))

/** A method id: the one its plugin matches on, so it is lowercase and stable (`link`, `code`, `invite`). */
const PairingMethodId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u, { message: 'a pairing method id is lowercase letters, digits or "-", at most 32 characters' }),
)
type PairingMethodId = typeof PairingMethodId.Type

/** What an offer can show the other side: a link or QR to open, a short code to read out, free text to paste. */
const PairingPresentation = Schema.Literals(['link', 'qr', 'code', 'text'])
type PairingPresentation = typeof PairingPresentation.Type

/** One way to hand the offer over: the kind and the value a client renders (a URL is never printed in a log). */
const PairingPresent = Schema.Struct({
  kind: PairingPresentation,
  /** A URL for `link`/`qr`, the code for `code`, the one-liner or blob for `text`. */
  value: Schema.NonEmptyString,
})
type PairingPresent = typeof PairingPresent.Type

/**
 * How a joiner can reach the offer: the carriers it offered, richest first. `lan` needs no relay and no third party,
 * `iroh` hole-punches, `relay` always works. A joiner races them and keeps the first handshake that completes.
 */
const CarrierKind = Schema.Literals(['lan', 'iroh', 'relay'])
type CarrierKind = typeof CarrierKind.Type

/** One reachable carrier of an offer. `address` is a URL, an iroh endpoint id (with its addresses) or a relay URL. */
export const PairingReach = Schema.Union([
  Schema.TaggedStruct('Lan', { url: Schema.NonEmptyString, address: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct('Iroh', {
    endpoint: Schema.NonEmptyString,
    addresses: Schema.optionalKey(Schema.Array(Schema.String)),
    relayUrl: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('Relay', { url: Schema.NonEmptyString, rendezvous: Schema.optionalKey(Schema.String) }),
])
export type PairingReach = typeof PairingReach.Type

/** The carrier a session actually runs on, as both screens show it: `direct (LAN) 2 ms`, `direct (iroh) 31 ms`, `via relay`. */
export const PairingPath = Schema.Struct({
  kind: Schema.Literals(['lan', 'iroh-direct', 'iroh-relayed', 'relay']),
  rttMs: Schema.optionalKey(Millis),
  /** The relay host, the LAN address or the iroh relay a person reads. Never a secret. */
  via: Schema.optionalKey(Schema.String),
})
export type PairingPath = typeof PairingPath.Type

/**
 * What the owner grants the device a method pairs, in the vocabulary x-device-scopes already applies: exposure entries
 * and an optional lifetime and approval. A method may narrow it (a `link` that predates `approve` ignores it), never widen.
 */
export const PairingGrant = Schema.Struct({
  /** Exposure entries (`@default`, `@admin`, operation ids). Empty means the installation's default, as `devices.pair` does. */
  expose: Schema.Array(Schema.NonEmptyString),
  /** How long the device lives after pairing; omitted means it never expires. */
  deviceTtlSeconds: Schema.optionalKey(Positive),
  /** Let the device approve runs. Only a method that can carry it sets it. */
  approve: Schema.optionalKey(Schema.Boolean),
  /**
   * Hold the device until the owner compares the match code both screens show, as `devices.pair { confirm: true }` does. The
   * `link` method honors it; a method whose owner decision is its consent (`code`) ignores it, and no method narrows a grant.
   */
  confirm: Schema.optionalKey(Schema.Boolean),
})
export type PairingGrant = typeof PairingGrant.Type

/** A minted offer: what to show, how long it lives, and where a joiner can reach it. */
const PairingOffer = Schema.Struct({
  id: Schema.NonEmptyString,
  method: PairingMethodId,
  /** When the offer stops working (`pairing.accept` refuses it after that). */
  expiresAt: Millis,
  /** Every way to hand it over; a client renders all of them (a link, its QR, the code). */
  present: Schema.Array(PairingPresent),
  /** Carriers a joiner may race, richest first. Empty means the method's own single path (a relay link). */
  reach: Schema.Array(PairingReach),
})
type PairingOffer = typeof PairingOffer.Type

/** A method other plugins offer: its row in `pairing.methods`, and what a client needs to pick it. */
export const PairingMethod = Schema.Struct({
  id: PairingMethodId,
  label: Schema.NonEmptyString,
  /** What an offer of this method can show; `[]` means it only delivers itself (a helper-minted one-liner). */
  presents: Schema.Array(PairingPresentation),
  /** Someone on the offering side must compare a code or accept the request before the device is let in. */
  needsOwnerDecision: Schema.Boolean,
})
export type PairingMethod = typeof PairingMethod.Type

/** A joiner's pending request the owner has not decided yet, for methods that take one (`code`). */
export const PairingRequest = Schema.Struct({
  id: Schema.NonEmptyString,
  method: PairingMethodId,
  offer: Schema.NonEmptyString,
  /** The name the joiner presented; shown next to the code the owner compares. */
  name: Schema.String,
  /** The code both sides show: the owner reads it out and compares it before deciding. `null` for a method with no code. */
  code: Schema.NullOr(Schema.String),
  /** The joiner's own did:key when it proved one, so the owner can recognize a returning helper. */
  did: Schema.NullOr(Schema.String),
  createdAt: Millis,
})
export type PairingRequest = typeof PairingRequest.Type

/**
 * Where a joining method reports the match code the moment its handshake fixes it, before the owner decides: the caller
 * that runs `pairing.accept` (a CLI, a client) provides it and prints the code, which is what the person on the other
 * screen compares. A method resolves it with `Effect.serviceOption`, so a caller that provides nothing still gets the
 * code in `pairing.accept`'s answer, only after the decision.
 */
interface PairingCodesShape {
  /** Shows one match code to the person joining. It is not a secret: the owner compares it, the handshake fixed it. */
  readonly show: (sas: string) => Effect.Effect<void>
}

export class PairingCodes extends Context.Service<PairingCodes, PairingCodesShape>()('notrecode/pairing/PairingCodes') {}

/** What a joiner gets once a method paired it: which installation, which device, the code both sides compare, the path. */
export const PairingAccepted = Schema.Struct({
  /** The installation that paired the device, `did:key` or its installation id. */
  installation: Schema.NonEmptyString,
  deviceId: Schema.NonEmptyString,
  /** The short code both screens show; compared by a person, never a secret for a machine to check. */
  sas: Schema.String,
  path: PairingPath,
  /**
   * A `secret:ALIAS` reference to what the device uses to connect (or to a browser store key). A reference, never the
   * credential: a joiner resolves it server-side and a log or a terminal never prints it.
   */
  credentials: Schema.NullOr(Schema.String.check(Schema.isPattern(/^secret:[A-Za-z0-9_.-]+$/u))),
})
export type PairingAccepted = typeof PairingAccepted.Type

/** The owner's decision on one pending request. */
const PairingDecision = Schema.Struct({
  request: PairingRequest,
  decision: Schema.Literals(['allowed', 'refused']),
  /** The device a `allowed` request became; `null` when refused, or when the method registered no device from here. */
  deviceId: Schema.NullOr(Schema.String),
})
type PairingDecision = typeof PairingDecision.Type

/** What the offering side sees while it waits: no one yet, a request to decide, paired, or the offer is gone. */
export const PairingWatchEvent = Schema.Union([
  Schema.TaggedStruct('Waiting', {}),
  Schema.TaggedStruct('Requested', { request: PairingRequest }),
  Schema.TaggedStruct('Paired', { deviceId: Schema.NonEmptyString, sas: Schema.String, path: PairingPath }),
  Schema.TaggedStruct('Expired', {}),
  Schema.TaggedStruct('Refused', {}),
])
export type PairingWatchEvent = typeof PairingWatchEvent.Type

/** A method that is not installed or does not take this call, with the installed ones named so the caller can retry. */
export class PairingUnknownMethod extends Schema.TaggedError<PairingUnknownMethod>()('PairingUnknownMethod', {
  method: PairingMethodId,
  /** The methods `pairing.methods` lists right now, sorted. */
  known: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('`pairing.methods` lists the installed ones; enable the plugin that provides this method, or pick another.')),
  ),
}) {}

/** A method refused the call itself: an expired offer, a code already used, a missing relay. */
export class PairingFailure extends Schema.TaggedError<PairingFailure>()('PairingFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const PairingError = Schema.Union([PairingUnknownMethod, PairingFailure])

export const pairingMethods = defineOperation({
  id: 'pairing.methods',
  kind: 'query',
  description:
    'The pairing methods installed right now, each with what it can present and whether the owner must decide. Plugins add a method with a `finalize` on this operation; empty means no way to pair.',
  input: Schema.Struct({}),
  output: Schema.Array(PairingMethod),
})

export const pairingOffer = defineOperation({
  id: 'pairing.offer',
  kind: 'mutation',
  asksAs: 'offers to pair a device',
  exposure: ['admin'],
  description:
    'Mints a pairing offer on this installation with the named method: what to show, how long it lives, which carriers a joiner may race, and what the device will be granted. Runs only when the person asked: the offer lets someone else in.',
  input: Schema.Struct({
    method: PairingMethodId,
    grant: PairingGrant,
    /** How long the offer stays acceptable. Default: the method decides (a one-time link is minutes). */
    ttlSeconds: Schema.optionalKey(Positive),
    /** Carriers to offer, richest first. Omitted: the method's own choice. */
    carriers: Schema.optionalKey(Schema.Array(CarrierKind)),
    /** The name of the person or installation the offer is meant for, when the method shows it. */
    peer: Schema.optionalKey(Schema.String),
  }),
  output: PairingOffer,
  error: PairingError,
  matchKey: input => input.method,
})

export const pairingAccept = defineOperation({
  id: 'pairing.accept',
  kind: 'mutation',
  asksAs: 'pairs with another installation',
  exposure: ['admin'],
  description:
    'Joins an offer minted elsewhere: hands the method its value (a link, a code, a blob), presents the caller name, runs the handshake and returns the installation, the device, the code both sides compare and the chosen path. Runs only when the person asked: it makes this installation a device of another.',
  input: Schema.Struct({
    method: PairingMethodId,
    /** The link, code or blob the offer presented. */
    value: Schema.NonEmptyString,
    /** What the other side shows a person: this installation, or the helper using it. */
    name: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80)),
  }),
  output: PairingAccepted,
  error: PairingError,
  matchKey: input => input.method,
})

export const pairingRequests = defineOperation({
  id: 'pairing.requests',
  kind: 'query',
  exposure: ['admin'],
  description: 'Joiners waiting for the owner to compare their code and decide, oldest first, for every method that asks one.',
  input: Schema.Struct({
    /** Only this method's requests. */
    method: Schema.optionalKey(PairingMethodId),
    /** Only this offer's requests. */
    offer: Schema.optionalKey(Schema.NonEmptyString),
  }),
  output: Schema.Array(PairingRequest),
})

export const pairingDecide = defineOperation({
  id: 'pairing.decide',
  kind: 'mutation',
  asksAs: 'answers a pairing request',
  exposure: ['admin'],
  approval: true,
  description:
    'Answers one pending pairing request: allows it (the device is let in and the method runs its side) or refuses it. Runs only when the person asked: the person who compares the code is the one who decides, so it needs `confirm: true`.',
  input: Schema.Struct({
    request: Schema.NonEmptyString,
    method: PairingMethodId,
    allow: Schema.Boolean,
    /** The person saw the code on both screens; a method with `needsOwnerDecision` requires it. */
    confirm: Schema.Literal(true),
  }),
  output: PairingDecision,
  error: PairingError,
  matchKey: input => input.method,
})

export const pairingWatch = defineOperation({
  id: 'pairing.watch',
  kind: 'subscription',
  description:
    'Follows one offer from the offering side: `Waiting`, then `Requested` when a joiner asks, `Paired` once it is in, or `Expired`/`Refused`. A client shows the code and the path from here.',
  input: Schema.Struct({
    offer: Schema.NonEmptyString,
    /** The offer existed when it was minted; its method routes the watch. */
    method: PairingMethodId,
  }),
  output: PairingWatchEvent,
  error: PairingError,
  matchKey: input => input.method,
})

export const operations = [pairingMethods, pairingOffer, pairingAccept, pairingRequests, pairingDecide, pairingWatch] as const
