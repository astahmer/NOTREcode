import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { type NotificationKind, NotificationKinds, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'

/** The producer identity a message to a person is published under; the center accepts the kind from this owner only. */
const agentMailProducer: Participant = { id: 'agent-mail', kind: 'service' }

/**
 * An agent messaged a person. The payload names the message, who sent it and the message it replies to, so a surface can
 * answer it through `agents.send { replyTo }` without re-reading the mailbox; the body is the message text, never an
 * envelope, a peer's token or a mailbox address.
 */
export const mailReceivedKind = NotificationKinds.define({
  id: 'mail.received',
  title: 'Agent mail arrives',
  look: { icon: 'mail', label: 'Mail' },
  version: 1,
  producer: 'agent-mail',
  severity: 'info',
  payload: Schema.Struct({
    mailId: Schema.String.check(Schema.isMaxLength(200)),
    from: Schema.String.check(Schema.isMaxLength(200)),
    replyTo: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  }),
})

/** The kind the center accepts from this producer, registered by whoever composes it with the center. */
export const mailNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: mailReceivedKind, owner: { ...agentMailProducer, installation: null } }]

/** One message is one row: a replayed delivery updates it instead of stacking another. */
export const mailReceivedDedupeKey = (mailId: string): string => `mail.received:${mailId}`.slice(0, 400)

/** What one message to a person says, and who reads it. */
export interface ReceivedMail {
  /** The person the message is for: the participant id after `human:`. */
  readonly participant: string
  readonly mailId: string
  readonly from: string
  readonly replyTo: string | null
  /** The thread the message came from, so the row's badge counts it. */
  readonly thread: string | null
  readonly title: string
  readonly body: string
}

/**
 * One neutral event, published as the agent-mail producer: a center stores it if one is loaded, and nothing happens
 * when it is not, so messaging a person never depends on the inbox. The mail row stays the record, and its state still
 * follows the person reading the notice (see the inbox read taps in the plugin).
 */
export const publishReceivedMail = Effect.fn('received mail publish')(function* (mail: ReceivedMail): Effect.fn.Return<PublishReceipt, never, Kernel> {
  const dedupeKey = mailReceivedDedupeKey(mail.mailId)
  const mailId = mail.mailId.slice(0, 200)
  const from = mail.from.slice(0, 200)
  const payload = mail.replyTo === null ? { mailId, from } : { mailId, from, replyTo: mail.replyTo.slice(0, 200) }
  const subject = {
    kind: 'mail',
    id: mailId,
    ...(mail.thread === null ? {} : { thread: mail.thread }),
  }
  return yield* NotificationKinds.publish({
    kind: mailReceivedKind,
    payload,
    audience: { _tag: 'Participant', participant: mail.participant },
    eventId: dedupeKey.slice(0, 200),
    dedupeKey,
    subject,
    title: mail.title.slice(0, 200),
    body: mail.body.slice(0, 2_000),
    occurredAt: yield* Clock.currentTimeMillis,
  }).pipe(
    withInvocation({
      participant: agentMailProducer,
      scope: mail.thread === null ? {} : { thread: mail.thread },
      correlationId: `mail-notification:${mail.mailId}`.slice(0, 200),
    }),
    Effect.provideService(CallerGrant, undefined),
  )
})
