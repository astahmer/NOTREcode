import type { KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import {
  PairingCodes,
  type PairingAccepted,
  PairingFailure,
  type PairingMethod,
  type PairingPath,
  type PairingReach,
  type PairingRequest,
  pairingAccept,
  pairingDecide,
  pairingMethods,
  pairingOffer,
  pairingRequests,
  pairingWatch,
  type PairingWatchEvent,
} from '@notrecode/pairing/contracts'
import { Duration, Effect, Layer, Option, Schedule, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import type { CarrierPath, DirectCarrier, DirectReach } from '@notrecode/runtime-contracts/relay-carrier'
import { relayCryptoLayer } from './channel.ts'
import { type HeadStarts, pairByCode, pairDevice } from './client.ts'
import { type PairingDoor, PairingDoors } from './door.ts'
import { PairingLinks } from './link.ts'
import type { DeviceStore } from './store.ts'

/**
 * The relay's two pairing methods, contributed to `@notrecode/pairing` exactly as its README prescribes: each appends its
 * row with a `finalize` on `pairing.methods`, implements the method-scoped operations with an impl matched on its id at
 * strength `normal`, and touches neither the kernel nor the pairing plugin.
 *
 * 1. `link` is today's one-time pairing link and its QR code: single use, expiring, and the QR is only a rendering of the
 *    link, never a second method;
 * 2. `code` is a reusable door: a value that names the installation and where to ask, carrying no secret. The joiner's
 *    channel fixes the match code it reads out, and the owner's `pairing.decide` both admits it and creates the device.
 *
 * Both end in the same registry (`devices.pair`'s tables), so a device's exposure, lifetime, approval and revocation do
 * not depend on which method paired it.
 */

type OfferInput = Schema.Schema.Type<typeof pairingOffer.input>
type AcceptInput = Schema.Schema.Type<typeof pairingAccept.input>
type DecideInput = Schema.Schema.Type<typeof pairingDecide.input>
type Offer = Schema.Schema.Type<typeof pairingOffer.output>

/** What the giving side is: the installation's relay, its key, and the store every method writes its devices to. */
export interface PairingMethodDeps {
  /** `relay.url`, or `undefined` when this installation has none. */
  readonly url: string | undefined
  /** `relay.appUrl`: the page a link opens on a phone. */
  readonly appUrl: string | undefined
  readonly identity: KeyIdentity
  /** The installation's rendezvous id on its relay: where a joiner knocks. */
  readonly rendezvous: string
  readonly store: DeviceStore
  /** Mints the link a `link` offer shows: `devices.pair`'s own behavior, shared so the two cannot drift. */
  readonly mintLink: (input: {
    readonly expose?: ReadonlyArray<string> | undefined
    readonly ttlSeconds?: number | undefined
    readonly deviceTtlSeconds?: number | undefined
    readonly approve?: boolean | undefined
    readonly confirm?: boolean | undefined
  }) => Effect.Effect<{ readonly id: string; readonly link: string; readonly qr: string; readonly expiresAt: number }, PairingFailure>
  /** The direct reaches the serving process listens on now (iroh); a `code` offer lists them for the joiner to race. */
  readonly directReaches: Effect.Effect<ReadonlyArray<DirectReach>>
  /** The direct carriers this side can dial when it joins; none means the relay path only. */
  readonly carriers: Effect.Effect<ReadonlyArray<DirectCarrier>>
  /** The race's head starts; default the plan's (`defaultHeadStarts`). */
  readonly headStarts?: HeadStarts | undefined
  /** How often a watcher re-reads its offer (the owner's decision, or the joiner showing up). Default 1 s. */
  readonly check: Duration.Input
}

const linkRow: PairingMethod = { id: 'link', label: 'Pairing link', presents: ['link', 'qr'], needsOwnerDecision: false }
const codeRow: PairingMethod = { id: 'code', label: 'Pairing code', presents: ['code'], needsOwnerDecision: true }

const failure = (message: string, hint: string) => new PairingFailure({ message, hint })

const notConfigured = (key: 'url' | 'appUrl') =>
  failure(
    `relay.${key} is not set`,
    key === 'url'
      ? 'Pairing needs this installation’s own relay. Deploy one (deploy/README.md) or run `notre config set relay.url wss://…`, then offer again.'
      : 'Set relay.appUrl to the page a phone opens (`notre config set relay.appUrl https://…`), then offer again.',
  )

const notALink = failure('this is not a relay pairing link', 'Pass the whole link `notre pair` printed, or a `notre-door-1:` code with --method code.')

const notACode = failure(
  'this is not a pairing code',
  'Pass the whole `notre-door-1:` code the other machine printed (`notre get-help --method code`), or a pairing link.',
)

/** A transport failure carries no hint of its own: the recovery path is the one a pairing retry takes. */
const hintOf = (error: { readonly _tag: string } & { readonly hint?: string }): string =>
  'hint' in error && error.hint !== undefined ? error.hint : 'Check that the relay the offer names is reachable from here, then retry.'

/** Every store refusal is the method's own refusal: same tags, same recovery path, never a bare storage error. */
const stored = <A, R>(effect: Effect.Effect<A, { readonly message: string; readonly hint: string }, R>) =>
  effect.pipe(Effect.mapError(error => failure(error.message, error.hint)))

const pairingPath = (via: string): PairingPath => ({ kind: 'relay', via })

/** A direct reach as the pairing contract lists it; an iroh endpoint is dialed by the installation's did, whose key is its id. */
const reachOf = (installation: string, reach: DirectReach): ReadonlyArray<PairingReach> => {
  if (reach.kind === 'iroh')
    return reach.relayUrl === undefined
      ? [{ _tag: 'Iroh', endpoint: installation, addresses: reach.addresses }]
      : [{ _tag: 'Iroh', endpoint: installation, addresses: reach.addresses, relayUrl: reach.relayUrl }]
  const [url] = reach.addresses
  return url === undefined || url === '' ? [] : [{ _tag: 'Lan', url }]
}

/** A parked request as the pairing contract reads it: the door it waits at is the offer it belongs to. */
const toPairingRequest = (row: {
  readonly id: string
  readonly door: string
  readonly did: string
  readonly name: string
  readonly code: string
  readonly createdAt: number
}): PairingRequest => ({ id: row.id, method: 'code', offer: row.door, name: row.name, code: row.code, did: row.did, createdAt: row.createdAt })

/** A watch that polls: the same state twice emits once, so a client never re-reads an unchanged offer. */
const changes = (stream: Stream.Stream<{ readonly key: string; readonly event: PairingWatchEvent }, PairingFailure>) =>
  stream.pipe(
    Stream.changesWith((left, right) => left.key === right.key),
    Stream.map(state => state.event),
  )

const polling = <A, E, R>(effect: Effect.Effect<A, E, R>, check: Duration.Input) => Stream.fromEffectSchedule(effect, Schedule.spaced(check))

/** Both methods' contributions: each row first, then the four operations matched on its id. */
export const relayPairingMethods = (deps: PairingMethodDeps): ReadonlyArray<Contribution> => {
  const offerOf = (input: OfferInput): Effect.Effect<Offer, PairingFailure> => {
    // An empty grant exposes the installation's default, exactly as `devices.pair` reads it.
    const expose = input.grant.expose.length === 0 ? undefined : input.grant.expose
    const deviceTtlSeconds = input.grant.deviceTtlSeconds
    const approve = input.grant.approve
    if (input.method === 'link')
      return Effect.gen(function* () {
        if (deps.url === undefined) return yield* notConfigured('url')
        if (deps.appUrl === undefined) return yield* notConfigured('appUrl')
        const pairing = yield* deps.mintLink({ expose, ttlSeconds: input.ttlSeconds, deviceTtlSeconds, approve, confirm: input.grant.confirm })

        return {
          id: pairing.id,
          method: 'link' as const,
          expiresAt: pairing.expiresAt,
          present: [
            { kind: 'link' as const, value: pairing.link },
            // The QR is a rendering of that one link: scanning it is opening the same value on a phone.
            { kind: 'qr' as const, value: pairing.qr },
          ],
          reach: [{ _tag: 'Relay' as const, url: deps.url, rendezvous: deps.rendezvous }],
        }
      })
    return Effect.gen(function* () {
      if (deps.url === undefined) return yield* notConfigured('url')
      const ttlSeconds = input.ttlSeconds ?? 600
      const door = yield* stored(
        deps.store
          .createDoor({
            expose: expose ?? ['@default'],
            ttlMs: ttlSeconds * 1_000,
            deviceTtlMs: deviceTtlSeconds === undefined ? null : deviceTtlSeconds * 1_000,
            approve: approve === true,
          })
          .pipe(Effect.provide(relayCryptoLayer)),
      )
      const direct = yield* deps.directReaches

      const fields: PairingDoor = {
        relay: deps.url,
        rendezvous: deps.rendezvous,
        installation: deps.identity.did,
        door: door.id,
        expiresAt: door.expiresAt,
      }
      return {
        id: door.id,
        method: 'code' as const,
        expiresAt: door.expiresAt,
        present: [{ kind: 'code' as const, value: PairingDoors.format(direct.length === 0 ? fields : { ...fields, direct }) }],
        // Richest first, as the joiner races them: direct carriers, then the relay that always applies.
        reach: [...direct.flatMap(reach => reachOf(deps.identity.did, reach)), { _tag: 'Relay' as const, url: deps.url, rendezvous: deps.rendezvous }],
      }
    })
  }

  /**
   * The joining side's answer. The token the joiner received stays with it: the contract hands back a `secret:` reference
   * or nothing, and this build has no secret writer, so `credentials: null` says "nothing to resolve". No log, artifact
   * or terminal ever sees the credential.
   */
  const accepted = (paired: {
    readonly installation: string
    readonly deviceId: string
    readonly sas: string
    readonly path: CarrierPath
  }): PairingAccepted => ({
    installation: paired.installation,
    deviceId: paired.deviceId,
    sas: paired.sas,
    // The carrier that won the race: both screens show the same path the handshake ran on.
    path: { kind: paired.path.kind, via: paired.path.via },
    credentials: null,
  })

  const accepting = Layer.mergeAll(relayCryptoLayer, Socket.layerWebSocketConstructorGlobal)

  /** Where the caller shows the code the handshake fixed, when it provided one: before anyone decides, not after. */
  const codeSink = Effect.map(Effect.serviceOption(PairingCodes), Option.getOrUndefined)

  const acceptOf = (input: AcceptInput): Effect.Effect<PairingAccepted, PairingFailure> => {
    if (input.method === 'link')
      return Effect.gen(function* () {
        const link = PairingLinks.parse(input.value)
        if (Option.isNone(link)) return yield* notALink
        const codes = yield* codeSink

        return accepted(
          yield* pairDevice({ link: link.value, name: input.name, onCode: codes === undefined ? undefined : codes.show }).pipe(
            Effect.provide(accepting),
            Effect.mapError(error => failure(error.message, hintOf(error))),
          ),
        )
      })
    return Effect.gen(function* () {
      const door = PairingDoors.parse(input.value)
      if (Option.isNone(door)) return yield* notACode
      const codes = yield* codeSink

      return accepted(
        yield* pairByCode({
          door: door.value,
          name: input.name,
          onCode: codes === undefined ? undefined : codes.show,
          carriers: yield* deps.carriers,
          headStarts: deps.headStarts,
        }).pipe(
          Effect.provide(accepting),
          Effect.mapError(error => failure(error.message, hintOf(error))),
        ),
      )
    })
  }

  const decideOf = (input: DecideInput) => {
    if (input.method === 'link')
      return Effect.fail(
        failure(
          'a link pairing asks no one to decide: it pairs once and expires',
          'A link’s device is confirmed with `notre devices confirm <id> --code XXXX-XXXX`; `notre pairing requests` lists the codes that wait for a decision.',
        ),
      )
    return Effect.gen(function* () {
      const found = yield* stored(deps.store.request(input.request))
      if (found === undefined)
        return yield* failure(`no pairing request ${input.request}`, 'List the ones waiting with `notre pairing requests`, then pass one of their ids.')
      if (found.status !== 'pending')
        return yield* failure(`pairing request ${input.request} is already ${found.status}`, '`notre pairing requests` lists what still waits for you.')
      if (!input.allow) {
        const refused = yield* stored(deps.store.refuseRequest(found.id))
        return { request: toPairingRequest(refused ?? found), decision: 'refused' as const, deviceId: null }
      }
      const approved = yield* stored(deps.store.approveRequest(found.id))
      if (approved === undefined)
        return yield* failure(
          'the door this request waits at expired before the approval',
          'Ask for a fresh pairing code (on the other machine, `notre get-help --method code` mints one), then join it again.',
        )

      return { request: toPairingRequest(approved.request), decision: 'allowed' as const, deviceId: approved.device.id }
    }).pipe(
      // The approval mints the device's token: the store's randomness lives in the relay's crypto layer, as it does for
      // `devices.pair`, so the impl provides it here instead of asking every caller for it.
      Effect.provide(relayCryptoLayer),
    )
  }

  /** One door from the offering side: nobody yet, a joiner asking, paired, or gone. Read from the store, so a decision in another process shows up. */
  const watchCode = (offer: string) =>
    changes(
      polling(
        Effect.gen(function* () {
          const requests = yield* stored(deps.store.requestsFor(offer))
          const paired = requests.find(request => request.deviceId !== null)
          if (paired !== undefined && paired.deviceId !== null)
            return {
              key: `paired:${paired.deviceId}`,
              event: { _tag: 'Paired', deviceId: paired.deviceId, sas: paired.code, path: pairingPath(deps.url ?? 'relay') } as const,
            }
          const pending = requests.find(request => request.status === 'pending')
          if (pending !== undefined) return { key: `requested:${pending.id}`, event: { _tag: 'Requested', request: toPairingRequest(pending) } as const }
          const live = yield* stored(deps.store.door(offer))

          return live === undefined ? { key: 'expired', event: { _tag: 'Expired' } as const } : { key: 'waiting', event: { _tag: 'Waiting' } as const }
        }),
        deps.check,
      ),
    )

  /** One link from the offering side: the device it became, or the offer that expired without one. */
  const watchLink = (offer: string) =>
    changes(
      polling(
        Effect.gen(function* () {
          const device = yield* stored(deps.store.deviceByPairing(offer))
          if (device !== undefined)
            return {
              // A link not held for confirmation was admitted on its handshake, so it has no code left to show.
              key: `paired:${device.id}`,
              event: { _tag: 'Paired', deviceId: device.id, sas: device.sas ?? '', path: pairingPath(deps.url ?? 'relay') } as const,
            }
          const live = yield* stored(deps.store.pairing(offer))

          return live === undefined ? { key: 'expired', event: { _tag: 'Expired' } as const } : { key: 'waiting', event: { _tag: 'Waiting' } as const }
        }),
        deps.check,
      ),
    )

  return [
    contribute(pairingMethods).finalize({ name: 'link', map: methods => Effect.succeed([...methods, linkRow]) }),
    contribute(pairingMethods).finalize({ name: 'code', map: methods => Effect.succeed([...methods, codeRow]) }),
    contribute(pairingRequests).finalize({
      name: 'code',
      // `pairing.requests` declares no error, so a store failure here is a defect: the read fails loudly instead of
      // answering "nothing waits" while joiners sit at a door.
      map: (requests, input) =>
        input.method !== undefined && input.method !== 'code'
          ? Effect.succeed(requests)
          : Effect.map(Effect.orDie(stored(deps.store.pendingRequests({ door: input.offer }))), parked => [...requests, ...parked.map(toPairingRequest)]),
    }),
    contribute(pairingOffer).impl({ name: 'link', strength: 'normal', match: { keys: ['link'] }, run: offerOf }),
    contribute(pairingAccept).impl({ name: 'link', strength: 'normal', match: { keys: ['link'] }, run: acceptOf }),
    contribute(pairingDecide).impl({ name: 'link', strength: 'normal', match: { keys: ['link'] }, run: decideOf }),
    contribute(pairingWatch).impl({ name: 'link', strength: 'normal', match: { keys: ['link'] }, run: input => watchLink(input.offer) }),
    contribute(pairingOffer).impl({ name: 'code', strength: 'normal', match: { keys: ['code'] }, run: offerOf }),
    contribute(pairingAccept).impl({ name: 'code', strength: 'normal', match: { keys: ['code'] }, run: acceptOf }),
    contribute(pairingDecide).impl({ name: 'code', strength: 'normal', match: { keys: ['code'] }, run: decideOf }),
    contribute(pairingWatch).impl({ name: 'code', strength: 'normal', match: { keys: ['code'] }, run: input => watchCode(input.offer) }),
  ]
}
