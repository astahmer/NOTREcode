import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type NotificationAction, NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'
import { reviewsAccept, reviewsReject, reviewsRequestChanges } from './contracts.ts'

/** The producer identity a review request is published under; the center accepts the kind from this owner only. */
const reviewsProducer: Participant = { id: 'reviews', kind: 'service' }

/**
 * Accept, send back and reject run the review decisions with the review's own id, under whoever clicks: each operation
 * re-checks the caller and that the review is still pending when it runs. A decision from the row archives it; a request
 * for changes keeps it, because the same review comes back with the next round.
 */
const decisions = [
  NotificationKinds.action({
    descriptor: { id: 'accept', label: 'Accept', fields: [], style: 'primary' },
    target: reviewsAccept,
    fixed: subject => ({ reviewIds: [subject.id] }),
    outcome: 'resolve',
  }),
  NotificationKinds.action({
    descriptor: { id: 'request-changes', label: 'Request changes', fields: ['text'], style: 'secondary' },
    target: reviewsRequestChanges,
    fixed: subject => ({ reviewId: subject.id }),
  }),
  NotificationKinds.action({
    descriptor: { id: 'reject', label: 'Reject', fields: ['reason'], style: 'danger' },
    target: reviewsReject,
    fixed: subject => ({ reviewId: subject.id }),
    outcome: 'resolve',
  }),
]

/**
 * Work an agent finished under a human's review. The payload names the review, its round and how many files it touched,
 * so a row can say what waits without the diff: the readable text is the notification's own title and body.
 */
export const reviewRequestedKind = NotificationKinds.define({
  id: 'reviews.requested',
  title: 'A review is requested',
  version: 1,
  producer: 'reviews',
  severity: 'ready',
  actions: decisions,
  payload: Schema.Struct({
    reviewId: Schema.String.check(Schema.isMaxLength(200)),
    round: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    files: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
})

/** The kind the center accepts from this producer, registered by whoever composes it with the center. */
export const reviewNotificationKinds: ReadonlyArray<{
  readonly kind: typeof reviewRequestedKind
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: reviewRequestedKind, owner: { ...reviewsProducer, installation: null } }]

/** The offers a surface shows on a review row: the decisions above, in the order a person wants them. */
export const reviewActions: ReadonlyArray<NotificationAction> = decisions.map(action => action.descriptor)

/** What one review request says, and the person whose decision it waits on. */
interface RequestedReview {
  /** The human who started the reviewed run: the review waits on them. */
  readonly participant: string
  readonly reviewId: string
  readonly threadId: string
  readonly round: number
  readonly files: number
  readonly title: string
  readonly body: string
}

/** One review is one row, and a new round is a new occurrence of it: the round keeps the two apart. */
const dedupeKey = (reviewId: string): string => `reviews.requested:${reviewId}`.slice(0, 400)

/** Who publishes and closes a review's row: the reviews producer, in the review's thread. */
const asProducer =
  (review: { readonly reviewId: string; readonly threadId: string }) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      withInvocation({
        participant: reviewsProducer,
        scope: { thread: review.threadId },
        correlationId: `review-notification:${review.reviewId}`,
      }),
      Effect.provideService(CallerGrant, undefined),
    )

/**
 * One neutral event, published as the reviews producer: a center stores it if one is loaded, and nothing happens when it
 * is not, so reviews never depends on the inbox. `reviews.list` stays the record either way.
 */
const publish = Effect.fn('review notice publish')(function* (review: RequestedReview) {
  const key = dedupeKey(review.reviewId)
  const occurredAt = yield* Clock.currentTimeMillis
  return yield* NotificationKinds.publish({
    kind: reviewRequestedKind,
    payload: { reviewId: review.reviewId, round: review.round, files: review.files },
    audience: { _tag: 'Participant', participant: review.participant },
    eventId: `${key}:${review.round}`.slice(0, 200),
    dedupeKey: key,
    sourceRevision: review.round,
    subject: { kind: 'review', id: review.reviewId, thread: review.threadId },
    title: review.title.slice(0, 200),
    body: review.body.slice(0, 2_000),
    actions: reviewActions,
    occurredAt,
  }).pipe(asProducer(review))
})

/**
 * Closes a review's inbox row once it is accepted or rejected, wherever that was decided (its card, `notre review`, the
 * row itself), so the Notifications count drops with it. Like `publish`, nothing happens without a center.
 */
const resolve = Effect.fn('review notice resolve')(function* (review: { readonly reviewId: string; readonly threadId: string; readonly round: number }) {
  const resolvedAt = yield* Clock.currentTimeMillis
  return yield* NotificationKinds.resolve({
    kind: reviewRequestedKind,
    dedupeKey: dedupeKey(review.reviewId),
    resolution: 'resolved',
    resolvedAt,
    // Published with its round as the revision, so only a resolve at that round (or later) closes it.
    sourceRevision: review.round,
  }).pipe(asProducer(review))
})

/** A review's inbox row: published when it waits on a person, closed once it is decided. */
export class ReviewNotices {
  static readonly dedupeKey = dedupeKey
  static readonly publish = publish
  static readonly resolve = resolve
}
