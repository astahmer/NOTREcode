import type { Participant } from '@notrecode/kernel/invocation'
import { type NotificationAction, type NotificationKind, NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { Schema } from 'effect'
import { invitesApprove, invitesDeny } from './contracts.ts'

/** The producer identity a waiting guest is published under; the center accepts the kind from this owner only. */
export const invitesProducer: Participant = { id: 'invites', kind: 'service' }

const decisions = [
  NotificationKinds.action({
    descriptor: { id: 'approve', label: 'Approve', fields: [], style: 'primary' },
    target: invitesApprove,
    fixed: subject => ({ code: subject.id }),
    outcome: 'resolve',
  }),
  NotificationKinds.action({
    descriptor: { id: 'deny', label: 'Deny', fields: [], style: 'danger' },
    target: invitesDeny,
    fixed: subject => ({ code: subject.id }),
    outcome: 'resolve',
  }),
]

/**
 * A browser opened a named person's link and waits for the person who shared it (D65–D66): the name the link was for,
 * the two words the browser shows and the browser on its device, with Approve and Deny. The same path a web-auth sign-in
 * request uses to reach its owner. Never the browser's request id, a token or an address.
 */
export const inviteJoinRequestKind = NotificationKinds.define({
  id: 'invites.join-request',
  title: 'Someone waits to join a shared thread',
  version: 1,
  producer: invitesProducer.id,
  severity: 'blocking',
  actions: decisions,
  payload: Schema.Struct({
    name: Schema.NullOr(Schema.String.check(Schema.isMaxLength(60))),
    matchCode: Schema.String.check(Schema.isMaxLength(100)),
    device: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
    thread: Schema.String.check(Schema.isMaxLength(200)),
  }),
})

export const inviteJoinActions: ReadonlyArray<NotificationAction> = decisions.map(action => action.descriptor)

/** One waiting browser is one notification: approving, denying or expiring it closes the same row. */
export const inviteJoinDedupeKey = (id: string): string => `invites.join-request:${id}`

/** The kind the center accepts from this producer, registered through the built-in entry. */
export const invitesNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: inviteJoinRequestKind, owner: { ...invitesProducer, installation: null } }]
