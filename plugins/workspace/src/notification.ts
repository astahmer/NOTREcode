import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { NotificationKinds, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import type { ParticipantRef } from '@notrecode/threads/contracts'
import { Clock, Effect, Schema } from 'effect'

/** The producer an Auto landing is published under; the center accepts the kind from this owner only. */
const workspaceProducer: Participant = { id: 'workspace', kind: 'service' }

/** A project's Auto landed a thread workspace: the owner learns what moved and how to take it back. */
const autoLandedKind = NotificationKinds.define({
  id: 'workspaces.autoLanded',
  title: 'Auto landed a thread',
  version: 1,
  producer: 'workspace',
  severity: 'ready',
  payload: Schema.Struct({ thread: Schema.String.check(Schema.isMaxLength(200)) }),
})

export const workspaceNotificationKinds = [{ kind: autoLandedKind, owner: { ...workspaceProducer, installation: null } satisfies ParticipantRef }]

/**
 * One event per Auto landing, to the installation's owner: a center stores it in the inbox if one is loaded, and nothing
 * happens when none is, so landing never depends on the inbox. The queue entry is the key: Auto announces one landing
 * once, however many times a replayed queue says it landed, and a person's own landing is never announced.
 */
export const publishAutoLanded = Effect.fn('auto landing publish')(function* (notice: {
  readonly thread: string
  readonly entryId: string
  readonly title: string
  readonly body: string
}): Effect.fn.Return<PublishReceipt, never, Kernel> {
  const occurredAt = yield* Clock.currentTimeMillis
  const dedupeKey = `workspaces.autoLanded:${notice.entryId}`.slice(0, 400)
  return yield* NotificationKinds.publish({
    kind: autoLandedKind,
    payload: { thread: notice.thread },
    audience: { _tag: 'Owner' },
    eventId: dedupeKey.slice(0, 200),
    dedupeKey,
    subject: { kind: 'thread', id: notice.thread, thread: notice.thread },
    title: notice.title.slice(0, 200),
    body: notice.body.slice(0, 2_000),
    occurredAt,
  }).pipe(
    withInvocation({ participant: workspaceProducer, scope: { thread: notice.thread }, correlationId: `auto-land:${notice.thread}` }),
    Effect.provideService(CallerGrant, undefined),
  )
})
