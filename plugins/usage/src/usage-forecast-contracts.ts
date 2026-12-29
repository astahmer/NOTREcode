import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { UsageStoreError } from '@notrecode/runtime-contracts/usage'

const Millis = Schema.Int
const Percent = Schema.Number

/** One quota window carried forward at the pace it was used lately. An estimate: a change of pace moves it. */
export const WindowForecast = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  used: Percent,
  /** Null when the provider names none, or when the last reading is older than the reset it named. */
  resetsAt: Schema.NullOr(Millis),
  startsAt: Schema.NullOr(Millis),
  /** Points used per hour lately; null while the readings are too few to say. */
  pacePerHour: Schema.NullOr(Schema.Number),
  /** Points per hour, from now on, that would use up what is left exactly at the reset; null when the reset is unknown. */
  lastingPerHour: Schema.NullOr(Schema.Number),
  /** When the window is spent at this pace, only when that is before its reset; `now` when it already is. */
  runsOutAt: Schema.NullOr(Millis),
  /** Percent used when the window resets at this pace; null when the pace or the reset is unknown. */
  usedAtReset: Schema.NullOr(Percent),
  /** The readings since the window started, oldest first, and the present one. */
  series: Schema.Array(Schema.Struct({ at: Millis, used: Percent })),
})
export type WindowForecast = typeof WindowForecast.Type

export const AccountForecast = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  /** `known`: the forecast stands on a reading. `unread`: none was obtained. `unreported`: its CLI has no quota read. */
  state: Schema.Literals(['known', 'unread', 'unreported']),
  readAt: Schema.NullOr(Millis),
  /** The window that binds the account: the first to run out, else the one that ends up fullest. Null without a reading. */
  window: Schema.NullOr(WindowForecast),
  /** The plan window with nothing left right now, which may be a shorter one than `window`; `until` is its reset. */
  spent: Schema.NullOr(Schema.Struct({ label: Schema.String, until: Schema.NullOr(Millis) })),
  others: Schema.Array(WindowForecast),
})
export type AccountForecast = typeof AccountForecast.Type

/** One moment and how much of the pool was, or will be, used by then. */
const PoolPoints = Schema.Array(Schema.Struct({ at: Millis, used: Percent }))

/** The accounts of one service as one pool over the coming seven days: each account is 100%, whatever its plan, and their paces add up. */
export const ServicePlan = Schema.Struct({
  kind: Schema.String,
  start: Millis,
  end: Millis,
  /** The accounts with a reading, in the order their turns come. */
  accounts: Schema.Array(Schema.String),
  /** 100 for each account with a reading: two accounts are 200. */
  capacity: Percent,
  /** What they have used together, out of `capacity`. */
  used: Percent,
  /** Points used per hour lately by all of them together; null while no account's pace is known. */
  pacePerHour: Schema.NullOr(Schema.Number),
  /** The last three days, oldest first, up to now; it starts where every account has a reading. */
  past: PoolPoints,
  /** From now to `end` at that pace; it falls where an account resets. */
  ahead: PoolPoints,
  /** The resets in the seven days: each gives one account its 100% back. */
  resets: Schema.Array(Schema.Struct({ at: Millis, account: Schema.String })),
  /** Whole hours on end with one account to use; `account` is null while none of them has quota left. */
  segments: Schema.Array(Schema.Struct({ start: Millis, end: Millis, account: Schema.NullOr(Schema.String) })),
  noneFreeHours: Schema.Int,
  /** Accounts of this service the plan leaves out, because nothing says how full they are. */
  unread: Schema.Array(Schema.String),
})
export type ServicePlan = typeof ServicePlan.Type

export const QuotaForecast = Schema.Struct({
  now: Millis,
  /** Soonest to run out first. Null when no accounts plugin answers. */
  accounts: Schema.NullOr(Schema.Array(AccountForecast)),
  /** The first service to have no account left first. */
  services: Schema.Array(ServicePlan),
})
export type QuotaForecast = typeof QuotaForecast.Type

export const usageQuotaForecast = defineOperation({
  id: 'usage.quotaForecast',
  kind: 'query',
  exposure: ['ui'],
  description:
    'How long the quota of each AI service lasts at the pace it was used lately, and which account to work on. For every service its accounts as one pool over the coming seven days (each account is 100%, so two are 200%): how much is used, the pace of all together, the resets, the account to use hour by hour and the hours in which nothing is left. For every enabled account the window that binds it, when it resets and when it would run out alone. An estimate from recorded readings; no CLI runs. `accounts` is null when no accounts plugin answers. Read-only.',
  input: Schema.Struct({}),
  output: QuotaForecast,
  error: UsageStoreError,
})
