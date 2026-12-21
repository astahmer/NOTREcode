import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { NotificationKinds, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'

/** The producer identity a low-space notice is published under; the center accepts the kind from this owner only. */
const diskProducer: Participant = { id: 'disk', kind: 'service' }

/** One kind per producer, declared where it is written: a low volume, once per crossing, resolved when it recovers. */
export const lowSpaceKind = NotificationKinds.define({
  id: 'disk.lowSpace',
  title: 'Free disk space is low',
  version: 1,
  payload: Schema.Struct({ availableBytes: Schema.Number, floorBytes: Schema.Number }),
  severity: 'failed',
  producer: 'disk',
})

/**
 * The kind the center accepts from this producer, declared on the `disk` entry (M62): before, nothing registered it, so
 * every low-space notice was refused and Notification rules could not name it.
 */
export const diskNotificationKinds: ReadonlyArray<ProducedNotificationKind> = [{ kind: lowSpaceKind, owner: { ...diskProducer, installation: null } }]

/**
 * Runs a publish or a resolve as the disk producer with no caller grant: the center authenticates the owner it registered
 * the kind under, so a notice the watcher or a person's own `disk.usage` read raises is never published as that person.
 */
export const asDiskProducer = <A, E, R>(effect: Effect.Effect<A, E, R>, volume: string) =>
  effect.pipe(
    withInvocation({ participant: diskProducer, scope: {}, correlationId: `disk.lowSpace:${volume}`.slice(0, 200) }),
    Effect.provideService(CallerGrant, undefined),
  )
