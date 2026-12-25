import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { type NotificationKind, NotificationKinds, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'

/** The producer identity a received drop is published under; the center accepts the kind from this owner only. */
const dropProducer: Participant = { id: 'drop', kind: 'service' }

/**
 * Something arrived for a person: text, a file or a sealed secret. The payload names the drop only, so a surface can
 * open it by id; the sender's note is the body and the preview stays bounded by the settings that wrote it. Never the
 * text of what was sent and never a secret, whose sealed form lives in the drop store.
 */
export const dropReceivedKind = NotificationKinds.define({
  id: 'drop.received',
  title: 'Something is dropped to you',
  look: { icon: 'download', label: 'Drop' },
  version: 1,
  producer: 'drop',
  severity: 'info',
  payload: Schema.Struct({ dropId: Schema.String.check(Schema.isMaxLength(200)) }),
})

/** The kind the center accepts from this producer, registered by whoever composes it with the center. */
export const dropNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: dropReceivedKind, owner: { ...dropProducer, installation: null } }]

/** One drop is one notice: a replayed publish updates its row instead of stacking another. */
export const dropReceivedDedupeKey = (drop: string): string => `drop.received:${drop}`.slice(0, 400)

/** What a received drop says, and who gets it. */
export interface DropNotice {
  /** The recipient participant id. Device and peer identities reach it as `human` with their did, as their calls do. */
  readonly participant: { readonly id: string }
  readonly title: string
  readonly body: string
  readonly url: string
  readonly thread: string | null
  readonly drop: string
}

/**
 * One neutral event, published as the drop producer: a center stores it if one is loaded, and nothing happens when it
 * is not, so drop never imports the inbox and an installation without it keeps working. The drop row stays the record;
 * a missing center is no failure, and delivery is best effort by the neutral contract.
 */
export const publishDropNotice = Effect.fn('drop notice publish')(function* (notice: DropNotice): Effect.fn.Return<PublishReceipt, never, Kernel> {
  const dedupeKey = dropReceivedDedupeKey(notice.drop)
  const drop = notice.drop.slice(0, 200)
  const subject = {
    kind: 'drop',
    id: drop,
    ...(notice.thread === null ? {} : { thread: notice.thread }),
  }
  return yield* NotificationKinds.publish({
    kind: dropReceivedKind,
    payload: { dropId: notice.drop.slice(0, 200) },
    audience: { _tag: 'Participant', participant: notice.participant.id },
    eventId: dedupeKey.slice(0, 200),
    dedupeKey,
    subject,
    title: notice.title.slice(0, 200),
    body: notice.body.slice(0, 2_000),
    url: notice.url.slice(0, 200),
    occurredAt: yield* Clock.currentTimeMillis,
  }).pipe(
    withInvocation({
      participant: dropProducer,
      scope: notice.thread === null ? {} : { thread: notice.thread },
      correlationId: `drop-notification:${notice.drop}`.slice(0, 200),
    }),
    Effect.provideService(CallerGrant, undefined),
  )
})
