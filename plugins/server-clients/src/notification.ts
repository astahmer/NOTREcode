import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { type NotificationKind, NotificationKinds, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'

/** The producer identity a new remote client is published under; the center accepts the kind from this owner only. */
const serverClientsProducer: Participant = { id: 'server-clients', kind: 'service' }

/**
 * A machine this installation has never met connected as a remote client. The payload names the session, so a surface
 * can open the history row it already records; the client's name and host stay in the body, never a token or an address
 * list.
 */
const serverClientNewKind = NotificationKinds.define({
  id: 'server-clients.new',
  title: 'A new machine connects',
  look: { icon: 'monitor', label: 'New machine' },
  version: 1,
  producer: 'server-clients',
  severity: 'info',
  payload: Schema.Struct({ sessionId: Schema.String.check(Schema.isMaxLength(200)) }),
})

/** The kind the center accepts from this producer, registered by whoever composes it with the center. */
export const serverClientNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: serverClientNewKind, owner: { ...serverClientsProducer, installation: null } }]

/** One session is one notice: a dropped and reopened session under the same id is the news it already was. */
const serverClientNewDedupeKey = (sessionId: string): string => `server-clients.new:${sessionId}`.slice(0, 400)

/** What one new remote client says, and the owner it tells. */
export interface NewRemoteClient {
  /** The runtime's configured participant: the owner whose inbox gets the row. */
  readonly owner: string
  readonly sessionId: string
  readonly title: string
  readonly body: string
}

/**
 * One neutral event, published as the server-clients producer: a center stores it if one is loaded, and nothing happens
 * when it is not, so serving a client never depends on the inbox. The session row stays the record either way.
 */
export const publishNewRemoteClient = Effect.fn('new remote client publish')(function* (
  client: NewRemoteClient,
): Effect.fn.Return<PublishReceipt, never, Kernel> {
  const dedupeKey = serverClientNewDedupeKey(client.sessionId)
  return yield* NotificationKinds.publish({
    kind: serverClientNewKind,
    payload: { sessionId: client.sessionId.slice(0, 200) },
    audience: { _tag: 'Participant', participant: client.owner },
    eventId: dedupeKey.slice(0, 200),
    dedupeKey,
    subject: { kind: 'server', id: client.sessionId.slice(0, 200) },
    title: client.title.slice(0, 200),
    body: client.body.slice(0, 2_000),
    occurredAt: yield* Clock.currentTimeMillis,
  }).pipe(
    withInvocation({
      participant: serverClientsProducer,
      scope: {},
      correlationId: `server-client-notification:${client.sessionId}`.slice(0, 200),
    }),
    Effect.provideService(CallerGrant, undefined),
  )
})
