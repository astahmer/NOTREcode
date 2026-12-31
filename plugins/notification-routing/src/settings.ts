import { Schema } from 'effect'

/** `plugins.builtin.notification-routing.config`: which channels this installation dispatches to, and what interrupts a quiet window. */
export const NotificationRoutingConfig = Schema.Struct({
  channels: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description:
      'The channels this installation dispatches to. Default: the ones it installed — in-app always, desktop with OS notifications on, push with Web Push configured.',
  }),
  breakthrough: Schema.optionalKey(Schema.Array(Schema.Literals(['blocking', 'failed', 'ready', 'info']))).annotate({
    description: "The severities that interrupt quiet hours unless the person's own preference says otherwise. Default ['blocking'].",
  }),
  maxRecipients: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
    description: 'How many recipients one event may fan out to. Default 200; a wider audience is refused, never truncated.',
  }),
})
export type NotificationRoutingConfig = typeof NotificationRoutingConfig.Type
