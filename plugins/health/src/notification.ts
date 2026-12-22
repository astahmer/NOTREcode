import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { healthFindingKind, NotificationKinds, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect } from 'effect'

export { healthNotificationKinds } from '@notrecode/runtime-contracts/notifications'

/** The producer identity a health finding is published under; the center accepts the kind from this owner only. */
const observabilityProducer: Participant = { id: 'observability', kind: 'service' }

/** One entry is one row: a longer streak updates that row, and a recovery starts a new occurrence under the same key. */
const healthFindingDedupeKey = (key: string): string => `health.finding:${key}`.slice(0, 400)

/** What one health finding says, and the person it belongs to. */
export interface HealthFinding {
  /** The id of the participant the entry belongs to: the runtime's own participant. */
  readonly participant: string
  /** `source|problem`, the health entry's key. */
  readonly key: string
  /** The streak length when the threshold was crossed; it only grows, so it orders two reports of one entry. */
  readonly count: number
  /** A windowed check reports a measured condition instead of a streak of failures. */
  readonly windowed: boolean
  readonly title: string
  readonly body: string
}

/**
 * One neutral event, published as the observability producer: a center stores it if one is loaded, and nothing happens
 * when it is not, so health never depends on the inbox. `health.list` stays the record either way.
 */
export const publishHealthFinding = Effect.fn('health finding publish')(function* (finding: HealthFinding): Effect.fn.Return<PublishReceipt, never, Kernel> {
  const dedupeKey = healthFindingDedupeKey(finding.key)
  return yield* NotificationKinds.publish({
    kind: healthFindingKind,
    payload: { key: finding.key, count: finding.count, windowed: finding.windowed },
    audience: { _tag: 'Participant', participant: finding.participant },
    eventId: `${dedupeKey}:${finding.count}`.slice(0, 200),
    dedupeKey,
    sourceRevision: finding.count,
    subject: { kind: 'health', id: finding.key.slice(0, 200) },
    title: finding.title.slice(0, 200),
    body: finding.body.slice(0, 2_000),
    occurredAt: yield* Clock.currentTimeMillis,
  }).pipe(
    withInvocation({
      participant: observabilityProducer,
      scope: {},
      correlationId: `health-notification:${finding.key}`.slice(0, 200),
    }),
    Effect.provideService(CallerGrant, undefined),
  )
})
