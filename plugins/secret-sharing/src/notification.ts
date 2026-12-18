import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { type NotificationAction, type NotificationKind, NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'
import { type Grant, secretsGrantsApprove, secretsGrantsRevoke } from './contracts.ts'

/** The producer identity a proposed grant is published under; the center accepts the kind from this owner only. */
const secretSharingProducer: Participant = { id: 'secret-sharing', kind: 'service' }

const decisions = [
  NotificationKinds.action({
    descriptor: { id: 'approve', label: 'Approve', fields: [], style: 'primary' },
    target: secretsGrantsApprove,
    fixed: subject => ({ id: subject.id }),
    outcome: 'resolve',
  }),
  NotificationKinds.action({
    descriptor: { id: 'deny', label: 'Deny', fields: [], style: 'danger' },
    target: secretsGrantsRevoke,
    fixed: subject => ({ id: subject.id, confirm: true }),
    outcome: 'resolve',
  }),
]

/**
 * Someone proposed sharing a secret with a machine and it waits on the owner. The payload names the alias, the machine
 * and the run kind: never the value, which stays in this installation's store until a run resolves it.
 */
export const secretGrantProposedKind = NotificationKinds.define({
  id: 'secrets.grant-proposed',
  title: 'A secret grant waits for approval',
  version: 1,
  producer: secretSharingProducer.id,
  severity: 'blocking',
  actions: decisions,
  payload: Schema.Struct({
    secret: Schema.String.check(Schema.isMaxLength(200)),
    machine: Schema.String.check(Schema.isMaxLength(400)),
    scope: Schema.String.check(Schema.isMaxLength(200)),
  }),
})

/** The kind the center accepts from this producer, registered by whoever composes it with the center. */
export const secretSharingNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: secretGrantProposedKind, owner: { ...secretSharingProducer, installation: null } }]

const actions: ReadonlyArray<NotificationAction> = decisions.map(action => action.descriptor)

/** One grant is one card: approving or revoking it closes the same row. */
const dedupeKeyOf = (grant: string): string => `secrets.grant-proposed:${grant}`

/** In-process, as the kind's registered producer: the center accepts `secrets.grant-proposed` from nobody else. */
const asProducer = <A, E, R>(effect: Effect.Effect<A, E, R>, grant: string) =>
  effect.pipe(
    withInvocation({ participant: secretSharingProducer, scope: {}, correlationId: dedupeKeyOf(grant) }),
    Effect.provideService(CallerGrant, undefined),
  )

/**
 * The owner's card for a new proposal. With no center loaded nothing happens and the grant still waits in
 * `notre secrets grants`; a refused publish is logged, never retried here.
 */
export const notifyProposed = Effect.fn('secret grant notify')(function* (grant: Grant): Effect.fn.Return<void, never, Kernel> {
  const machine = grant.machineLabel ?? grant.machine
  const receipt = yield* asProducer(
    NotificationKinds.publish({
      kind: secretGrantProposedKind,
      payload: { secret: grant.secret, machine: grant.machine, scope: grant.scope },
      audience: { _tag: 'Owner' },
      eventId: dedupeKeyOf(grant.id),
      dedupeKey: dedupeKeyOf(grant.id),
      subject: { kind: secretGrantProposedKind.id, id: grant.id, label: grant.secret },
      title: `Share ${grant.secret} with ${machine} for ${grant.scope} runs?`.slice(0, 200),
      body: `Proposed by ${grant.proposedBy}${grant.note === null ? '' : `: ${grant.note}`}. Approve: \`notre secrets grants approve ${grant.id}\` · deny: \`notre secrets grants revoke ${grant.id} --confirm\`.`.slice(
        0,
        2_000,
      ),
      actions,
      occurredAt: grant.createdAt,
    }),
    grant.id,
  )
  if (receipt._tag === 'Failed')
    yield* Effect.logWarning('secret-sharing: the proposed grant was not notified; it still waits in `notre secrets grants`', { message: receipt.message })
})

/** Closes the owner's card once the grant is decided, wherever it was decided. */
export const closeProposed = Effect.fn('secret grant notify close')(function* (input: {
  readonly grant: string
  readonly at: number
}): Effect.fn.Return<void, never, Kernel> {
  const receipt = yield* asProducer(
    NotificationKinds.resolve({ kind: secretGrantProposedKind, dedupeKey: dedupeKeyOf(input.grant), resolution: 'resolved', resolvedAt: input.at }),
    input.grant,
  )
  if (receipt._tag === 'Failed') yield* Effect.logWarning('secret-sharing: the decided grant stays in the inbox', { message: receipt.message })
})
