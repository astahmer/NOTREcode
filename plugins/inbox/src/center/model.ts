import {
  NotificationAction,
  type NotificationEvent,
  NotificationSeverity,
  NotificationSubject,
  NotificationUrgency,
} from '@notrecode/runtime-contracts/notifications'
import { Schema } from 'effect'
import type { AttentionKind } from '../contracts.ts'

export const Notice = Schema.Struct({
  producer: Schema.String,
  kind: Schema.String,
  kindVersion: Schema.Int,
  eventId: Schema.String,
  severity: NotificationSeverity,
  urgency: Schema.optionalKey(NotificationUrgency),
  subject: NotificationSubject,
  actions: Schema.Array(NotificationAction),
  groupKey: Schema.String,
})

export class CenterModel {
  static readonly noticeOf = (event: NotificationEvent): typeof Notice.Type => ({
    producer: event.producer,
    kind: event.kind,
    kindVersion: event.kindVersion,
    eventId: event.eventId,
    severity: event.severity,
    ...(event.urgency === undefined ? {} : { urgency: event.urgency }),
    subject: event.subject,
    actions: event.actions,
    groupKey: event.groupKey,
  })

  static readonly attentionFor = (severity: NotificationSeverity, actions: ReadonlyArray<unknown> = []): AttentionKind => {
    switch (severity) {
      case 'blocking':
        return 'needsApproval'
      case 'failed':
        return 'failed'
      case 'ready':
        // A ready notice that declares actions (a review waiting for accept or reject) asks the owner to decide.
        return actions.length > 0 ? 'needsApproval' : 'finished'
      case 'info':
        return 'notification'
    }
  }

  static readonly fingerprints = (event: NotificationEvent) => {
    // An urgency counts only when there is one, so the rows stored before it existed keep their fingerprint.
    const urgency = event.urgency === undefined ? [] : [event.urgency]
    const material = JSON.stringify([event.title, event.url, event.severity, event.subject, event.actions, ...urgency])
    return { material, detail: JSON.stringify([material, event.body]) }
  }

  static readonly safeUrl = (url: string | undefined): boolean =>
    url === undefined || (url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') && !Array.from(url).some(char => char <= ' ' || char === '\x7f'))
}
