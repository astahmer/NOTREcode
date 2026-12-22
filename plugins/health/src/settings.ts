import { Schema } from 'effect'

/** What `plugins.builtin.health.config` holds. */
export const HealthSettings = Schema.Struct({
  /** Failures in one streak before the inbox gets one notification. Default 3; 0 never notifies. */
  notifyAfter: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))).annotate({
    description: 'Failures in one streak before the inbox gets one notification. Default 3; 0 never notifies.',
  }),
  /** Entries kept. Default 500. */
  maxEntries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 100_000 }))).annotate({ description: 'Entries kept. Default 500.' }),
})
export type HealthSettings = typeof HealthSettings.Type
