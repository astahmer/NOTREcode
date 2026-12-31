import { contribute } from '@notrecode/kernel/contribution'
import { Participants, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Clock, Effect, Layer, Option, Schema } from 'effect'
import { HarnessUpdatePlan, HarnessUpdatePlanStale, HarnessUpdateReport, HarnessUpdateUnavailable } from './harness-update-schema.ts'
import { harnessUpdate, harnessUpdatePlan } from './version-update-contract.ts'
import { type GrantVerdict, MaintenanceGrant, type MaintenancePeer, MaintenanceRefused } from './maintenance-contract.ts'
import { GrantPolicy } from './maintenance-store.ts'
import { MaintenanceChannelFailure, MaintenancePeers, type MaintenancePeerOperation, type MaintenancePeersShape } from './maintenance.ts'

/**
 * The second carrier to enrolled machines: the federation peer channel every paired installation already answers on, for
 * a machine whose enrollment names no `notre serve` address and no token. A call is a signed, resource-free `peers.ask`, so
 * the peer sees the principal its own federation app authenticated — the calling installation's did — and its grant check
 * compares a real caller. Nothing here runs an installer elsewhere: the peer runs its own `harness.update`, after its own
 * grant check. Neither side needs a listening WebSocket server or a `notre serve` token.
 *
 * A peer is not the owner of the machine it asks, whatever the transport: a signed peer request arrives with no owner
 * session and no token grant, so the two operations a peer reaches here check the grant themselves, against the caller
 * the peer app authenticated, before they plan or run anything.
 */

/**
 * The operations a machine lets its fleet coordinator call, for its `peers.operations` allowlist
 * (`allowPeerOperations` in `@notrecode/federation`). Two of them are the peer-facing pair this file defines: a caller the
 * transport cannot describe as this machine's owner is grant-checked where the grant lives.
 */
export const maintenancePeerOperations: ReadonlyArray<{ readonly operation: string }> = [
  { operation: 'harness.grants' },
  { operation: 'harness.federatedPlan' },
  { operation: 'harness.federatedUpdate' },
]

/**
 * Where a paired installation answers over federation, as the pairing record knows it: the address its federation app is
 * reachable at. `None` means this installation holds no pairing for that machine, so nothing is sent to it.
 */
export type PairedUrl = (peer: MaintenancePeer) => Effect.Effect<Option.Option<string>>

/** What this machine's own grants say, read here so a peer's request is checked against the store that issues them. */
const GrantsAnswer = Schema.Struct({ machineId: Schema.String, grants: Schema.Array(MaintenanceGrant) })

/** The one sentence that fixes a refusal: the grant command for a missing or foreign row, then what each verdict means. */
const grantHint = (input: { readonly verdict: GrantVerdict; readonly recipient: string }) => {
  const grant = `notre harness grant --recipient ${input.recipient} --yes`
  const answers = {
    missing: `Its owner grants it on this machine: \`${grant}\`, then retry.`,
    foreign: `Its owner grants it on this machine: \`${grant}\`, then retry.`,
    valid: 'Nothing to fix: the grant is valid.',
    revoked: 'The owner revoked that grant: ask for a new one, or run the update on that machine yourself.',
    expired: `The grant expired: its owner issues a new one here (\`${grant}\`), then retry.`,
    uncovered: `The grant does not cover these CLIs: its owner issues one covering them (\`${grant}\`), then retry.`,
  } satisfies Record<GrantVerdict, string>
  return answers[input.verdict]
}

/** What a peer's request can fail with here: its grant, this machine's store, or the plan it named having drifted. */
const PeerFacingError = Schema.Union([MaintenanceRefused, HarnessUpdateUnavailable, HarnessUpdatePlanStale])
type PeerFacingError = typeof PeerFacingError.Type

/**
 * This machine's own refusal, kept as itself so a coordinator reads the same message and hint a person would; anything
 * else is reported as the machine being unable to answer.
 */
const asPeerFacing = (operation: string, error: unknown): PeerFacingError => {
  const known = Option.getOrUndefined(Schema.decodeUnknownOption(PeerFacingError)(error))
  if (known !== undefined) return known
  return new HarnessUpdateUnavailable({
    message: `this machine could not answer ${operation}.`,
    hint: 'Run it on that machine (`notre harness plan`, then `notre harness update`) to see why: a machine that cannot answer its own update is not updated.',
  })
}

/**
 * The grant check of the peer-facing pair: the caller the peer app authenticated, against the grants this machine holds,
 * for the CLIs it means to touch. A caller no grant covers is refused here, before anything is planned or installed.
 */
const requireGranted = Effect.fn('granted require')(function* (input: { readonly providers?: ReadonlyArray<string> | undefined }) {
  const kernel = yield* Kernel
  const invocation = yield* CurrentInvocation
  const answered = yield* kernel.invokeEncoded('harness.grants', {}).pipe(Effect.mapError(error => asPeerFacing('harness.grants', error)))
  const decoded = yield* Schema.decodeUnknownEffect(GrantsAnswer)(answered).pipe(
    Effect.mapError(
      () =>
        new HarnessUpdateUnavailable({
          message: 'this machine could not read its own maintenance grants, so nothing was planned or updated.',
          hint: 'Run `notre harness grants` on that machine: a store that cannot answer is not one to act on.',
        }),
    ),
  )
  const verdict = GrantPolicy.verdict({
    grants: decoded.grants,
    recipient: invocation.participant.id,
    machineId: decoded.machineId,
    providers: input.providers,
    now: yield* Clock.currentTimeMillis,
  })
  if (verdict === 'valid') return
  return yield* new MaintenanceRefused({
    machineId: decoded.machineId,
    recipient: invocation.participant.id,
    verdict,
    message: `no grant on this machine covers ${invocation.participant.id} (${verdict}), so nothing was planned or updated.`,
    hint: grantHint({ verdict, recipient: invocation.participant.id }),
  })
})

/** The peer-facing preview: the grant check, then this machine's own `harness.updatePlan`. */
const harnessFederatedPlan = defineOperation({
  id: 'harness.federatedPlan',
  kind: 'query',
  description:
    "The plan a fleet coordinator asks a machine for over the federation channel: this machine's own `harness.updatePlan`, after checking that the calling installation's grant covers it. Internal: `harness.updatePlan` is what a person and a local caller use. Changes nothing and installs nothing.",
  input: harnessUpdatePlan.input,
  output: HarnessUpdatePlan,
  error: PeerFacingError,
})

/** The peer-facing update: the grant check, then this machine's own `harness.update`. */
const harnessFederatedUpdate = defineOperation({
  id: 'harness.federatedUpdate',
  kind: 'mutation',
  description:
    "The fleet update a machine runs for a coordinator over the federation channel: its own `harness.update`, after checking that the calling installation's grant covers it. Internal: a person runs `harness.update` here; this one exists because another installation is never this machine's owner. Runs only when the other installation asked and its grant covers it.",
  input: harnessUpdate.input,
  output: HarnessUpdateReport,
  error: PeerFacingError,
})

/** The operations a machine registers to be reachable by its coordinator. */
export const federatedMaintenanceOperations = [harnessFederatedPlan, harnessFederatedUpdate] as const

/** The two peer-facing impls, for the plugin that registers `federatedMaintenanceOperations`. */
export const federatedMaintenanceContributions = [
  contribute(harnessFederatedPlan).impl({
    name: 'granted-peer',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        yield* requireGranted({ providers: input.providers })
        const kernel = yield* Kernel
        const answer = yield* kernel.invokeEncoded('harness.updatePlan', input).pipe(Effect.mapError(error => asPeerFacing('harness.updatePlan', error)))
        return yield* Schema.decodeUnknownEffect(HarnessUpdatePlan)(answer).pipe(
          Effect.mapError(
            () =>
              new HarnessUpdateUnavailable({
                message: 'this machine answered a plan this version cannot read.',
                hint: 'Update NOTREcode on that machine, then plan again.',
              }),
          ),
        )
      }),
  }),
  contribute(harnessFederatedUpdate).impl({
    name: 'granted-peer',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        yield* requireGranted({ providers: input.providers })
        const kernel = yield* Kernel
        const answer = yield* Participants.asPartOf('ai-accounts')(kernel.invokeEncoded('harness.update', input)).pipe(
          Effect.mapError(error => asPeerFacing('harness.update', error)),
        )
        return yield* Schema.decodeUnknownEffect(HarnessUpdateReport)(answer).pipe(
          Effect.mapError(
            () =>
              new HarnessUpdateUnavailable({
                message: 'this machine answered an update report this version cannot read.',
                hint: 'Update NOTREcode on that machine, then plan again.',
              }),
          ),
        )
      }),
  }),
] as const

/** What a peer's own error says, when it says it: its `message` or `reason`, and the next step it offers. */
const PeerWords = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
type PeerWords = typeof PeerWords.Type

/** A peer call's own failure, as the kernel hands it back: `PeerCallFailed` carries the host's typed error one level down. */
const PeerFailure = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  /** The host's own typed error, when the channel wrapped it: a refusal in its own words, or plain text. */
  error: Schema.optionalKey(Schema.Union([PeerWords, Schema.String, Schema.Null])),
})

const failure = (peer: MaintenancePeer, kind: 'unreachable' | 'lost' | 'refused', message: string, hint: string): MaintenanceChannelFailure =>
  new MaintenanceChannelFailure({ peerId: peer.peerId, kind, message, hint })

const refused = (peer: MaintenancePeer, operation: MaintenancePeerOperation, message: string, hint: string) =>
  failure(peer, 'refused', `${peer.peerId} declined ${operation}: ${message}`, hint)

const ofPeerError = (peer: MaintenancePeer, operation: MaintenancePeerOperation, error: unknown): MaintenanceChannelFailure => {
  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(PeerFailure)(error))
  if (decoded === undefined) return refused(peer, operation, 'an answer this version cannot read', 'Update NOTREcode on both installations, then plan again.')
  const tag = decoded._tag
  // The peer channel itself could not be reached: nothing ran there, so the machine is offline rather than refusing.
  if (tag === 'HostUnreachable')
    return failure(
      peer,
      'unreachable',
      `nothing answered for ${peer.peerId}: ${decoded.reason ?? decoded.message ?? 'the address it answers at is not reachable'}.`,
      'Check that the installation runs there and that the address its pairing recorded is the one it answers at, then plan again: an offline machine is never updated through a shell fallback.',
    )
  // The call reached a kernel that does not know the operation: that machine has no peer-facing fleet operations yet.
  if (tag === 'ResolutionError' && decoded.kind === 'UnknownOperation')
    return failure(
      peer,
      'refused',
      'this installation cannot sign a peer call: no federation channel answers here.',
      'Enable the federation plugin (`notre plugins enable federation`), pair that machine, then plan again.',
    )
  // `PeerCallFailed` carries the host's own typed error: the peer answered and declined, in its own words.
  const inner = typeof decoded.error === 'object' && decoded.error !== null ? decoded.error : undefined
  const textOf = typeof decoded.error === 'string' ? decoded.error : undefined
  return refused(
    peer,
    operation,
    inner?.message ?? inner?.reason ?? decoded.message ?? decoded.reason ?? textOf ?? decoded.hint ?? tag,
    inner?.hint ?? decoded.hint ?? 'That machine declined the call itself: fix what its refusal names there, then plan again.',
  )
}

/** The operation a machine answers a fleet request on: the peer-facing pair carries the grant check a peer needs. */
const peerOperationOf = (operation: MaintenancePeerOperation): string =>
  operation === 'harness.updatePlan' ? 'harness.federatedPlan' : operation === 'harness.update' ? 'harness.federatedUpdate' : 'harness.grants'

const call = Effect.fn('ai-accounts call')(function* (
  kernel: Kernel['Service'],
  locate: PairedUrl,
  request: { readonly peer: MaintenancePeer; readonly operation: MaintenancePeerOperation; readonly input: unknown },
): Effect.fn.Return<unknown, MaintenanceChannelFailure> {
  const peer = request.peer
  const paired = yield* locate(peer)
  if (Option.isNone(paired))
    return yield* failure(
      peer,
      'unreachable',
      `${peer.peerId} is enrolled without an address, and no pairing says where it answers, so nothing was sent to it.`,
      `Pair it again (\`notre pair\`, then \`notre harness peer-enroll --peer-id ${peer.peerId} --kind ${peer.kind} --principal ${peer.principal} --machine-id ${peer.machineId} --yes\`), or enroll the address its \`notre serve\` listens on.`,
    )
  const input = yield* Schema.decodeUnknownEffect(Schema.Json)(request.input).pipe(
    Effect.mapError(() =>
      refused(peer, request.operation, 'it takes JSON', `Nothing was sent to ${peer.peerId}. Report this: the fleet builds its own payloads.`),
    ),
  )
  return yield* kernel
    .invokeEncoded('peers.ask', { url: paired.value, operation: peerOperationOf(request.operation), input })
    .pipe(Effect.mapError(error => ofPeerError(peer, request.operation, error)))
})

const makeFederatedPeers = (kernel: Kernel['Service'], locate: PairedUrl): MaintenancePeersShape => ({
  invoke: request => call(kernel, locate, request),
})

/**
 * Provided to the kernel in front of the transport carrier, this makes a machine that is only paired reachable: the row
 * its coordinator prints comes from that machine's own answer, and its update runs there under its own grant.
 */
export const federatedMaintenancePeers = (locate: PairedUrl): Layer.Layer<MaintenancePeers, never, Kernel> =>
  Layer.effect(
    MaintenancePeers,
    Effect.map(Kernel, kernel => makeFederatedPeers(kernel, locate)),
  )
