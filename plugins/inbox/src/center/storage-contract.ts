import type { Invocation } from '@notrecode/kernel/invocation'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { NotificationAudienceUnsupported, NotificationRecipient, NotificationResolution, RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'
import { Notice } from './model.ts'

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const InboxSnooze = Schema.Union([Schema.TaggedStruct('Until', { at: Millis }), Schema.TaggedStruct('UntilChange', {})])
export type InboxSnooze = typeof InboxSnooze.Type

/** The recipient-owned state and the stored preview available to a separately composed action adapter. */
export const CenterFields = {
  notification: Schema.NullOr(Notice),
  seenAt: Schema.NullOr(Millis),
  archivedAt: Schema.NullOr(Millis),
  snooze: Schema.NullOr(InboxSnooze),
  expiresAt: Schema.NullOr(Millis),
  resolvedAt: Schema.NullOr(Millis),
  resolution: Schema.NullOr(NotificationResolution),
}

/** The bell's tabs, narrowed by kind (`inboxTabs`), active rows only. */
const inboxTabIds = ['for-you', 'needs-action', 'agents'] as const
export type InboxTab = (typeof inboxTabIds)[number]

/**
 * `answered` (M68, D162): the Needs action rows a producer closed after rewriting them into their outcome, with nothing
 * left to decide (a phone's request: `… · approved by sam`), so every person who heard of it reads who answered it.
 */
export const InboxView = Schema.Literals(['needs-you', 'all', 'unread', 'snoozed', 'archived', 'answered', ...inboxTabIds])
export type InboxView = typeof InboxView.Type

/**
 * How the center learns who an event reaches: the routing contract's resolver, taking the same `RouteRequest` the router
 * answers and returning the same recipients, so one composed resolver serves both seams. The center still re-checks each
 * recipient's access to the event's thread before it stores a row.
 */
export type AudienceResolver = (input: {
  readonly request: RouteRequest
  readonly invocation: Invocation
}) => Effect.Effect<ReadonlyArray<NotificationRecipient>, NotificationAudienceUnsupported, Kernel>

/** The routing question an event asks, so a resolver never learns the body, the payload or the actions. */
export const routeRequestOf = (event: {
  readonly audience: RouteRequest['audience']
  readonly kind: string
  readonly severity: RouteRequest['severity']
  readonly subject: { readonly kind: string; readonly id: string }
}): RouteRequest => ({
  audience: event.audience,
  kind: event.kind,
  severity: event.severity,
  subject: { kind: event.subject.kind, id: event.subject.id },
})
