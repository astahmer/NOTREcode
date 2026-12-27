import { Schema } from 'effect'

export const SubscriptionPrice = Schema.Struct({
  amount: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'What you pay per month.' }),
  currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)).annotate({ description: 'Three capital letters, such as USD or EUR.' }),
  usdPerUnit: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))).annotate({
    description: 'How many US dollars one unit of that currency is worth, so the plan can be compared with the API prices. Optional, and nothing is looked up.',
  }),
})
export type SubscriptionPrice = typeof SubscriptionPrice.Type

/** What `plugins.builtin.usage.config` holds. */
export const UsageSettings = Schema.Struct({
  subscriptions: Schema.optionalKey(Schema.Record(Schema.String, SubscriptionPrice)).annotate({
    description:
      'What each subscription costs you per month, by account id, and what one unit of its currency is worth in dollars if that is not USD. The Usage page sets it against what the same use would have cost at public API prices. Nothing is looked up or converted.',
  }),
  /** Growth control: old calls rolled up and copied to zstd segments by `usage.archive`. */
  archive: Schema.optionalKey(
    Schema.Struct({
      /** Calls from UTC days older than this are archived. Default 30. */
      olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))).annotate({
        description: 'Calls from UTC days older than this are archived. Default 30.',
      }),
      daily: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'Archive old calls and delete them from the hot table once a day, a minute after boot. Default true.',
      }),
      refill: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          'Add up again, by thread and participant, the archived days whose sums name neither yet (the Usage page says up to which day), from five minutes after boot and only while the server is quiet. It replaces the stored sums of those days and keeps the old ones: `notre usage put-back <day or month>` returns them. Turning it off stops one under way; the days done stay done. Default false.',
      }),
    }),
  ).annotate({ description: 'Growth control: old calls rolled up and copied to zstd segments by `usage.archive`.' }),
})
export type UsageSettings = typeof UsageSettings.Type
