import type { Participant } from '@notrecode/kernel/invocation'
import { type NotificationAction, NotificationKinds, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Schema } from 'effect'
import { webApproveAccess, webDenyAccess } from './contracts.ts'

/** The producer identity a sign-in request is published under; the center accepts the kind from this owner only. */
export const webAccessProducer: Participant = { id: 'web-auth', kind: 'service' }

const decisions = [
  NotificationKinds.action({
    descriptor: { id: 'approve', label: 'Approve', fields: [], style: 'primary' },
    target: webApproveAccess,
    // No `as`: Approve grants exactly what was asked (D91), so a View request never becomes an owner session from here.
    fixed: subject => ({ id: subject.id }),
    outcome: 'resolve',
  }),
  NotificationKinds.action({
    descriptor: { id: 'deny', label: 'Deny', fields: [], style: 'danger' },
    target: webDenyAccess,
    fixed: subject => ({ id: subject.id }),
    outcome: 'resolve',
  }),
]

/**
 * A browser waits for the owner to approve it. The payload is what an owner screen shows next to the buttons: the match
 * code to compare, the host and the name the browser gave. Never the browser's request id, a token or a path.
 */
export const webAccessRequestKind = NotificationKinds.define({
  id: 'web.access-request',
  title: 'Someone asks to sign in',
  version: 1,
  producer: 'web-auth',
  actions: decisions,
  severity: 'blocking',
  payload: Schema.Struct({ matchCode: Schema.String, host: Schema.String, name: Schema.NullOr(Schema.String) }),
})

/**
 * Approve and Deny run `web.approveAccess` / `web.denyAccess` with the request's owner-facing id (the subject), under
 * whoever clicks: the operation re-checks the caller's exposure and that the request is still pending when it runs.
 */
export const webAccessActions: ReadonlyArray<NotificationAction> = decisions.map(action => action.descriptor)

/** The kind the center accepts from this producer, declared on the `web-auth` entry. */
export const webAccessNotificationKinds: ReadonlyArray<ProducedNotificationKind> = [
  { kind: webAccessRequestKind, owner: { ...webAccessProducer, installation: null } },
]

/** One request is one notification: approving, denying or expiring it closes the same row. */
export const webAccessDedupeKey = (accessId: string): string => `web.access-request:${accessId}`
