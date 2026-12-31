import { contribute } from '@notrecode/kernel/contribution'
import { Participants, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Clock, Context, Effect, Option, Schema } from 'effect'
import { accountsProvisionReceive, ProvisionDelivery, ProvisionFailure, ProvisionState } from './provision-contracts.ts'
import { readProvisionHeader } from './provision-seal.ts'
import type { ProvisionTransportShape } from './provision-transport.ts'

/* oxlint-disable antislop/no-export-bag -- this module is one seam: the app mounts its peer-facing side and the sender mounts its carrier, so the entry points and the schemas they decode travel together. */
/**
 * The provisioning carrier over the federation peer channel: how one sealed delivery reaches the machine it was sealed
 * for, through the signed channel both installations already answer on, and how that machine decides whether the copy
 * may land. `accounts.provision.send` seals and hands the envelope to a `ProvisionTransport`; this is one, and the peer
 * side of it is one mutation the target's owner grants by name.
 *
 * Three decisions shape it:
 *
 * 1. **The resource carries the authority, not the call.** A copy is addressed to
 *    `notre://<target installation>/account-provision/<device id>`, a resource the target owns. Its owner grants one verb
 *    on it — `peers.accounts.provisionCopy` — to this installation's did, and the call is authorized against that grant
 *    before the kernel sees it. The input names no url and no did: the only address is the owner-keyed resource id.
 * 2. **The envelope is the payload, unchanged.** Nothing here seals or opens: `accounts.provision.send` sealed to the
 *    key the target registered (its headless `secret:DROP_KEY` public half), `accounts.provision.receive` opens it with
 *    that private key. No key is generated here, and no key is ever derived from a fleet or device id.
 * 3. **The target reads who called from the request it authenticated.** `peerAuthority` is injected, so a local call
 *    can never claim a peer's authority; the default production read (the peer app's `FederatedRequest` beside
 *    `CurrentInvocation`) is C21's. The arrival then runs `accounts.provision.receive` under `ProvisionInbound`, the
 *    witness only this ingress provides.
 *
 * A refusal is the target's own `ProvisionFailure`, carried back so the sender prints that machine's reason and hint;
 * the answer itself is the receipt id and its state, never a credential and never the envelope.
 */

/** The resource kind a target owns one entry per device of. */
const accountProvisionResourceKind = 'account-provision'

/** The one verb a target grants on that resource: this installation's private, peer-facing copy. */
const peersAccountsProvisionCopyId = 'peers.accounts.provisionCopy'

/**
 * The allowlist entry a target adds with `allowPeerOperations`: resource-kind bound, and with no `requires`, so sharing
 * anything else with an installation never lets it copy an account onto this machine.
 */
export const accountProvisionPeerOperations: ReadonlyArray<{
  readonly operation: string
  readonly resourceKind: string
  readonly resourceField: string
}> = [{ operation: peersAccountsProvisionCopyId, resourceKind: accountProvisionResourceKind, resourceField: 'target' }]

/**
 * The resource id of one device of one installation. The deployment settings hold the pair: the sending side maps a
 * confirmed `devices.list` id to the resource its target's owner shared, and the target answers as its own device id.
 */
export const accountProvisionResourceOf = (options: { readonly owner: string; readonly deviceId: string }): string =>
  `notre://${options.owner.slice('did:key:'.length)}/${accountProvisionResourceKind}/${options.deviceId}`

/**
 * The only shape the peer call accepts as an address: an owner-keyed resource of this kind. A url, a bare did or a local
 * device id is refused at the boundary, because the authority a copy needs is the grant on this resource.
 */
const AccountProvisionResource = Schema.String.check(
  Schema.isPattern(/^notre:\/\/[1-9A-HJ-NP-Za-km-z]+\/account-provision\/[A-Za-z0-9_:.-]+$/),
  Schema.isMaxLength(400),
)

/** The fields of a signed capability this ingress checks. The signature was verified against the owner key on arrival. */
export const GrantedCapability = Schema.Struct({
  id: Schema.String,
  resource: Schema.String,
  issuer: Schema.String,
  grantee: Schema.String,
  operations: Schema.Array(Schema.String),
  expiresAt: Schema.Int,
})
export type GrantedCapability = typeof GrantedCapability.Type

/**
 * Who called the peer-facing copy, read from the request the target's federation app authenticated: never a field of the
 * input, never a header a caller controls.
 */
interface ProvisionPeerCaller {
  /** The calling installation's `did:key`, from the signed request. */
  readonly installation: string
  /** The participant that signed it: the did the target's owner granted the verb to. */
  readonly participant: string
  /** The signed grant the request carried, decoded; absent when the call carried none. */
  readonly capability: GrantedCapability | undefined
}

/**
 * The injected read of an authenticated peer request. The product binding supplies it from `FederatedRequest` and
 * `CurrentInvocation`; a local invocation sees neither, so it can never pass for a peer.
 */
export type ProvisionPeerAuthority = Effect.Effect<ProvisionPeerCaller, ProvisionFailure, Kernel>

/**
 * The witness this ingress provides while it runs the arrival: the one thing that says a copy got here over a signed
 * channel the target's owner granted, rather than from a local caller. Nothing else provides it.
 */
export class ProvisionInbound extends Context.Service<ProvisionInbound, ProvisionInboundShape>()('@notrecode/ai-accounts/ProvisionInbound') {}
export interface ProvisionInboundShape {
  /** The `account-provision` resource the call was authorized on. */
  readonly resource: string
  /** The installation that sent it, as its signed request named it. */
  readonly installation: string
}

/** The sender's side: the map from a paired device to the resource its owner shared, and the kernel it calls through. */
export interface FederatedProvisionTransportOptions {
  /**
   * The resource this installation sends to, from deployment settings: a confirmed `devices.list` id of the target,
   * mapped to the `account-provision` resource its owner shared. `None` means no channel is configured for that machine.
   */
  readonly targetOf: (deviceId: string) => Effect.Effect<Option.Option<string>>
  /**
   * The kernel this carrier acts through, resolved by the plugin that mounts it (a `KernelHandle`). The seam's `deliver`
   * takes no services: a transport is a wire, so it holds the installation it speaks for.
   */
  readonly kernel: Effect.Effect<KernelShape>
}

/** The target's side: the device id this installation answers as, and who called the copy. */
export interface FederatedProvisionIngressOptions {
  /** The device id this installation answers as on its own `account-provision` resource. */
  readonly localDeviceId: string
  /** Who called the peer-facing copy: the authenticated request, injected so a local call cannot claim it. */
  readonly peerAuthority: ProvisionPeerAuthority
}

/** What a target answers the sender: the receipt it wrote and the state it reached, and nothing else. */
const ProvisionCopyReceipt = Schema.Struct({ receipt: Schema.String, state: ProvisionState })
type ProvisionCopyReceipt = typeof ProvisionCopyReceipt.Type

const failure = (reason: ProvisionFailure['reason'], message: string, hint: string) => new ProvisionFailure({ reason, message, hint })

/**
 * The one peer-facing mutation: the target's half of a copy. Private — a person never calls it, an installation reaches
 * it only under a grant its owner issued on the resource it names.
 */
export const peersAccountsProvisionCopy = defineOperation({
  id: peersAccountsProvisionCopyId,
  kind: 'mutation',
  description:
    "One machine's half of a provisioning copy: the sealed envelope an installation delivers onto this machine's own `account-provision` resource, opened here and written to this machine's secret store under the alias the plan named. The calling installation must hold the grant this machine's owner issued for that one verb on that resource; the delivery must be bound to this machine's device id and to its receipt. Internal: a `ProvisionTransport` reaches it over the signed federation channel; people never call it. Runs only when another installation delivers.",
  input: Schema.Struct({ target: AccountProvisionResource, delivery: ProvisionDelivery }),
  output: ProvisionCopyReceipt,
  error: ProvisionFailure,
})

const decodeInstallationInfo = Schema.decodeUnknownOption(Schema.Struct({ did: Schema.String }))

/** This installation's own did, read from federation: the owner half of every resource it answers for. */
const installationDid = (kernel: KernelShape): Effect.Effect<string, ProvisionFailure> =>
  kernel.invokeEncoded('federation.installation.info', {}).pipe(
    Effect.map(decodeInstallationInfo),
    Effect.mapError(() =>
      failure(
        'transport',
        'this installation answers no federation identity, so no owner can grant a provisioning copy to anyone',
        'Enable the federation plugin (`notre plugins enable federation`) on both machines, then retry.',
      ),
    ),
    Effect.flatMap(decoded =>
      Option.isSome(decoded)
        ? Effect.succeed(decoded.value.did)
        : Effect.fail(failure('transport', 'this installation answered an identity this version cannot read', 'Update NOTREcode, then retry.')),
    ),
  )

const deviceOf = (resource: string, kind: string): string | undefined => {
  const marker = `/${kind}/`
  const at = resource.indexOf(marker)
  return at === -1 ? undefined : resource.slice(at + marker.length)
}

/**
 * One level of a peer call's failure, as the kernel hands it back: `invokeEncoded` wraps the operation's own error in
 * `OperationFailed`, and federation wraps the host's typed error in `PeerCallFailed`, so a target's refusal sits two
 * levels down.
 */
const PeerFault = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Unknown),
})

/** The deepest refusal in a peer failure that decodes as this contract's own error, or none. */
const provisionFailureAt = (error: unknown, depth: number): ProvisionFailure | undefined => {
  const direct = Option.getOrUndefined(Schema.decodeUnknownOption(ProvisionFailure)(error))
  if (direct !== undefined) return direct
  if (depth >= 3) return undefined
  const fault = Option.getOrUndefined(Schema.decodeUnknownOption(PeerFault)(error))
  if (fault === undefined || fault.error === undefined || fault.error === null) return undefined
  return provisionFailureAt(fault.error, depth + 1)
}

/** What a peer failure says in its own words, at whatever level of the wrapper it says it. */
interface PeerWords {
  readonly message: string | undefined
  readonly hint: string | undefined
}

/** The first words a peer failure carries at any level: enough to say what happened when it is not this contract's error. */
const wordsAt = (error: unknown, depth: number): PeerWords => {
  const fault = Option.getOrUndefined(Schema.decodeUnknownOption(PeerFault)(error))
  if (fault === undefined) return { message: typeof error === 'string' ? error : undefined, hint: undefined }
  const own = { message: fault.message ?? fault.reason ?? fault._tag, hint: fault.hint }
  if (depth >= 3 || fault.error === undefined || fault.error === null) return own
  const inner = wordsAt(fault.error, depth + 1)
  return { message: own.message ?? inner.message, hint: own.hint ?? inner.hint }
}

/** The target's refusal, kept as itself so the sender prints that machine's own reason; anything else is our channel. */
const ofPeerFailure = (error: unknown, what: string): ProvisionFailure => {
  const known = provisionFailureAt(error, 0)
  if (known !== undefined) return known
  const words = wordsAt(error, 0)
  return failure(
    'transport',
    `the delivery could not be carried: ${words.message ?? what}`,
    words.hint ?? 'That machine refused the copy itself: fix what its refusal names there, then send again.',
  )
}

/**
 * The sender's half: read what the envelope is bound to without opening it, find the resource deployment settings map
 * that device to, and call the copy on it as this installation — the did the target's owner granted. The envelope
 * travels as it was sealed, so the two pieces that already exist stay the only key path: the target's headless
 * `secret:DROP_KEY` and the public half it registered with this installation. Nothing loads it by default:
 * `accounts.provision.send` still refuses `transport` on an installation that mounts no carrier.
 */
export const federatedProvisionTransport = (options: FederatedProvisionTransportOptions): ProvisionTransportShape => ({
  id: 'federation',
  deliver: delivery =>
    Effect.gen(function* () {
      const header = yield* readProvisionHeader(delivery.sealed)
      const mapped = yield* options.targetOf(header.target.deviceId)
      if (Option.isNone(mapped))
        return yield* failure(
          'transport',
          `no provisioning channel is configured for ${header.target.deviceId}, so nothing was sent`,
          `Map that machine to the resource its owner shared (\`notre://<their installation>/account-provision/<their device id>\`) in the deployment settings, then send again. The approval stands until it expires.`,
        )
      const kernel = yield* options.kernel
      const self = yield* installationDid(kernel)
      const answer = yield* Participants.asPartOf('ai-accounts')(
        kernel.invokeEncoded('peers.call', { resource: mapped.value, operation: peersAccountsProvisionCopyId, input: { target: mapped.value, delivery } }),
      ).pipe(
        // The grant names the installation, so the installation signs: no person's key travels with the envelope.
        withInvocation({ participant: { id: self, kind: 'human' }, scope: {}, correlationId: `provision-copy-${delivery.receipt}` }),
        Effect.catch(error => Effect.fail(ofPeerFailure(error, mapped.value))),
      )
      const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(ProvisionCopyReceipt)(answer))
      if (decoded === undefined)
        return yield* failure(
          'transport',
          'the target answered a shape this version cannot read, so the arrival here is unknown',
          'Update NOTREcode on both installations, then read the receipt on that machine with `notre accounts provision list`.',
        )
      if (decoded.receipt !== delivery.receipt || decoded.state !== 'received')
        return yield* failure(
          'transport',
          `the target answered receipt ${decoded.receipt} in state ${decoded.state}, not the arrival of ${delivery.receipt}`,
          'Read both machines (`notre accounts provision list`) and revoke what should not stand.',
        )
    }).pipe(Effect.withSpan('accounts provision federated copy', { attributes: { receipt: delivery.receipt } })),
})

/**
 * The target's half: the mutation a peer reaches, the guard in front of it, and the allowlist entry that names the one
 * resource kind and field it may be called on. The plugin that mounts it registers `accountProvisionPeerOperations` with
 * `allowPeerOperations`, so an installation the owner granted nothing cannot reach it at all.
 */
export const federatedProvisionIngress = (options: FederatedProvisionIngressOptions) => {
  /**
   * The authenticated caller, then the resource, then the envelope, then the arrival. Every check runs before
   * `accounts.provision.receive` is called, so a refusal leaves no receipt and no secret behind.
   */
  const copy = contribute(peersAccountsProvisionCopy).impl({
    name: 'grant-bound',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const caller = yield* options.peerAuthority
        const kernel = yield* Kernel
        const self = yield* installationDid(kernel)
        const mine = accountProvisionResourceOf({ owner: self, deviceId: options.localDeviceId })
        if (input.target !== mine)
          return yield* failure(
            'not-enrolled',
            `the copy names ${deviceOf(input.target, accountProvisionResourceKind) ?? input.target}, and this installation answers as ${options.localDeviceId}`,
            `Send it to the resource of \`${options.localDeviceId}\` on this installation (\`${mine}\`), or change this machine's device id in its deployment settings.`,
          )
        const grant = caller.capability
        if (grant === undefined)
          return yield* failure(
            'not-owner',
            'the copy carried no grant, so this machine cannot tell who was allowed to make it',
            "Ask this machine's owner for an invitation (`notre capabilities grant --resource <the account-provision resource> --grantee <their did> --operation peers.accounts.provisionCopy`), accept it there, then send again.",
          )
        if (grant.resource !== input.target || grant.issuer !== self)
          return yield* failure(
            'not-owner',
            `the grant the copy carried is not this machine's grant on ${input.target}`,
            "Ask this machine's owner for a grant on that exact resource, accept it on the sending installation, then send again.",
          )
        if (grant.grantee !== caller.participant)
          return yield* failure(
            'not-owner',
            `the grant names ${grant.grantee}, and the request was signed by ${caller.participant}`,
            'The sending installation must sign as the did the grant names; send again from the installation that accepted the invitation.',
          )
        if (!grant.operations.includes(peersAccountsProvisionCopyId))
          return yield* failure(
            'not-owner',
            `the grant does not include ${peersAccountsProvisionCopyId}`,
            'Ask this machine’s owner for a grant naming that verb, then send again.',
          )
        const now = yield* Clock.currentTimeMillis
        if (grant.expiresAt <= now)
          return yield* failure(
            'expired',
            `the grant to ${caller.installation} expired, so nothing was written`,
            "Ask this machine's owner to issue a new grant here, then send again.",
          )
        const header = yield* readProvisionHeader(input.delivery.sealed)
        if (header.receipt !== input.delivery.receipt)
          return yield* failure(
            'invalid',
            `the envelope is bound to receipt ${header.receipt}, not ${input.delivery.receipt}`,
            'Send the receipt the sender planned, or read the one that arrived with `notre accounts provision list`.',
          )
        if (header.target.deviceId !== options.localDeviceId)
          return yield* failure(
            'not-enrolled',
            `the envelope was sealed for ${header.target.deviceId}, and this installation answers as ${options.localDeviceId}`,
            'The sending installation must plan the copy for this machine; seal it again for that device id, then send it.',
          )
        if (header.transfer !== 'copy')
          return yield* failure(
            'invalid',
            `receipt ${input.delivery.receipt} is not a copy this machine can store`,
            'A copy lands in a secret store; a relayed sign-in is the target CLI’s own. Nothing was written.',
          )
        const received = yield* kernel.invoke(accountsProvisionReceive, { receipt: input.delivery.receipt, delivery: input.delivery }).pipe(
          Effect.provideService(ProvisionInbound, { resource: input.target, installation: caller.installation }),
          Effect.catch(error => Effect.fail(ofPeerFailure(error, 'this machine'))),
        )

        return { receipt: received.receipt, state: received.state } satisfies ProvisionCopyReceipt
      }).pipe(Effect.withSpan('accounts provision inbound copy', { attributes: { resource: input.target, receipt: input.delivery.receipt } })),
  })

  return { operations: [peersAccountsProvisionCopy] as const, contributions: [copy] as const }
}
