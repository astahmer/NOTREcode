import type { Kernel } from '@notrecode/kernel/kernel-service'
import { inAppChannel, type NotificationRecipient, type RouteOutcome, type RouteRequest, NotificationRoutes } from '@notrecode/runtime-contracts/notifications'
import { Effect, Option } from 'effect'
import type { NotificationChannel } from './contracts.ts'

/** One recipient a notification decides for, and the channels it allows, in the inbox's own channel vocabulary. */
type ReviewedNotification = ReadonlyArray<{
  readonly participant: NotificationRecipient
  readonly channels: ReadonlyArray<NotificationChannel>
}>

/** Why the router could not answer: bounded problem, specific detail. */
interface NotificationPolicyRefusal {
  readonly problem: string
  readonly hint: string
  readonly detail: string
}

/** A router channel in the inbox's vocabulary: the record a person reads is `inApp` here, `in-app` in routing. */
const inboxChannelOf = (channel: string): NotificationChannel | undefined =>
  channel === inAppChannel ? 'inApp' : channel === 'desktop' || channel === 'push' ? channel : undefined

const notificationRefusal = (outcome: Exclude<RouteOutcome, { _tag: 'Routed' } | { _tag: 'NoAdapter' }>): NotificationPolicyRefusal =>
  outcome._tag === 'Denied'
    ? { problem: 'notification routing refused to route an event', hint: outcome.hint, detail: outcome.message }
    : outcome._tag === 'Unsupported'
      ? { problem: `notification routing cannot decide the ${outcome.audience} audience`, hint: outcome.hint, detail: outcome.message }
      : {
          problem: 'notification routing could not read preferences for an event',
          hint: 'The row is in each recipient’s inbox (inbox.list) and desktop and web push stay quiet; run `notre doctor` for the plugin that stores notification settings.',
          detail: outcome.message,
        }

/**
 * The center's delivery policy, answered through `notify.route` by whichever router is loaded. No router answers `None`,
 * the center's signal to route by category alone; a refusal keeps its own bounded health message instead of a
 * fabricated delivery.
 */
export const routedDeliveryPolicy = {
  review: (request: RouteRequest): Effect.Effect<Option.Option<ReviewedNotification>, NotificationPolicyRefusal, Kernel> =>
    Effect.gen(function* () {
      const outcome = yield* NotificationRoutes.route(request)
      if (outcome._tag === 'NoAdapter') return Option.none<ReviewedNotification>()
      if (outcome._tag !== 'Routed') return yield* Effect.fail(notificationRefusal(outcome))

      return Option.some(
        outcome.recipients.map(recipient => ({
          participant: recipient.participant,
          channels: recipient.channels.flatMap(decision => {
            const channel = decision.decision === 'deliver' ? inboxChannelOf(decision.channel) : undefined
            return channel === undefined ? [] : [channel]
          }),
        })),
      )
    }),
}
