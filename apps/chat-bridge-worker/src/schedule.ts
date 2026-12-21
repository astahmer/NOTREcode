import { Schema } from 'effect'

/**
 * How often the Durable Object reads one watched place's history. A place someone wrote in during the last
 * `activeWindowMs` is read every `activeMs`; after that each empty read doubles the delay up to `idleMs`. A new message,
 * an interaction there or a post by the bot (`Touch`) makes it active again.
 */
export const PollSchedule = Schema.Struct({
  activeMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000)),
  idleMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000)),
  activeWindowMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** History reads one alarm makes at most: the Workers Free plan allows 50 subrequests per invocation. */
  maxPollsPerTick: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 45 })),
})
export type PollSchedule = typeof PollSchedule.Type

/** The decided defaults (plans/work/chat-bots.md, Cloudflare polling cost table): 2 s while active, a minute idle. */
export const defaultSchedule: PollSchedule = { activeMs: 2_000, idleMs: 60_000, activeWindowMs: 5 * 60_000, maxPollsPerTick: 40 }

/** One watched place: a mirrored thread or a listened channel, its cursor and when it is next read. */
export interface PlaceState {
  readonly place: string
  readonly guild: string
  /** The newest message id already handed over; `null` until the first read pins it to the channel's latest message. */
  readonly cursor: string | null
  readonly lastActivityAt: number | null
  /** Empty reads since the place went idle: each one doubles the delay. */
  readonly emptyPolls: number
  readonly dueAt: number
  /** Discord said this place's bucket is empty until then. */
  readonly blockedUntil: number
}

/** Past this many empty reads the delay is already at its ceiling; the count stops growing, so its row stops changing. */
const maxEmptyPolls = 16

const isActive = (state: PlaceState, schedule: PollSchedule, now: number) =>
  state.lastActivityAt !== null && now - state.lastActivityAt < schedule.activeWindowMs

/** The delay before the next read of a place, from its activity and the empty reads since it went idle. */
const nextDelay = (state: PlaceState, schedule: PollSchedule, now: number) =>
  isActive(state, schedule, now) ? schedule.activeMs : Math.min(schedule.idleMs, schedule.activeMs * 2 ** Math.min(state.emptyPolls, maxEmptyPolls))

/**
 * A place is read up to a quarter of its delay early when an alarm fires anyway. Idle places then fall onto the same
 * minute and share one alarm, so alarms (each a billed request) grow with active time, not with the number of places.
 */
const isDue = (state: PlaceState, schedule: PollSchedule, now: number) => state.dueAt - now <= nextDelay(state, schedule, now) / 4

/** The places to read in this alarm: due (or nearly), not blocked, oldest due first, at most `maxPollsPerTick`. */
const duePlaces = <State extends PlaceState>(input: {
  readonly places: ReadonlyArray<State>
  readonly schedule: PollSchedule
  readonly now: number
  readonly globalBlockedUntil: number
}) =>
  input.now < input.globalBlockedUntil
    ? []
    : input.places
        .filter(state => isDue(state, input.schedule, input.now) && state.blockedUntil <= input.now)
        .toSorted((left, right) => left.dueAt - right.dueAt)
        .slice(0, input.schedule.maxPollsPerTick)

/** When the next alarm should fire, or `null` when nothing is watched. Never earlier than a global rate limit. */
const nextAlarm = (input: { readonly places: ReadonlyArray<PlaceState>; readonly now: number; readonly globalBlockedUntil: number }) => {
  if (input.places.length === 0) return null
  const due = Math.min(...input.places.map(state => Math.max(state.dueAt, state.blockedUntil)))
  return Math.max(due, input.globalBlockedUntil, input.now)
}

const compareIds = (left: string, right: string) => {
  const a = BigInt(left)
  const b = BigInt(right)
  return a < b ? -1 : a > b ? 1 : 0
}

/** A message as the poll reads it: enough to order it, skip the bot's own and hand a person's text over. */
export interface PolledMessage {
  readonly id: string
  readonly human: boolean
  readonly authorId: string
  readonly authorName: string
  /** The author's avatar hash, when they set one (M57): the server fetches the picture for a guest's profile. */
  readonly authorAvatar?: string
  readonly text: string
}

/** What Discord's rate-limit headers said about this place's bucket after one read. */
export interface BucketState {
  readonly remaining: number | null
  readonly resetAfterMs: number | null
}

/**
 * One read's result applied to a place: the messages strictly after its cursor, oldest first, that a person wrote (never
 * the bot itself), the cursor moved to the newest id seen, and the next due time. A full page (`pageSize` messages)
 * means more are waiting, so the place is due again at once. Messages at or before the cursor are dropped, so an alarm
 * delivered twice hands nothing over twice.
 */
const applyPage = (input: {
  readonly state: PlaceState
  readonly messages: ReadonlyArray<PolledMessage>
  readonly bot: string | null
  readonly bucket: BucketState
  readonly pageSize: number
  readonly schedule: PollSchedule
  readonly now: number
}) => {
  const cursor = input.state.cursor
  const fresh = input.messages.filter(message => cursor === null || compareIds(message.id, cursor) > 0).toSorted((left, right) => compareIds(left.id, right.id))
  const handed = fresh.filter(message => message.human && message.authorId !== input.bot)
  // An empty first read pins '0' (before every snowflake): a still-null cursor would make the next read a first read
  // again, and a new thread's first message would be pinned as history instead of handed over.
  const newest = fresh.at(-1)?.id ?? cursor ?? '0'
  const active = handed.length > 0
  const touched: PlaceState = {
    ...input.state,
    cursor: newest,
    lastActivityAt: active ? input.now : input.state.lastActivityAt,
    emptyPolls: active || isActive(input.state, input.schedule, input.now) ? 0 : Math.min(maxEmptyPolls, input.state.emptyPolls + 1),
  }
  const blockedUntil = input.bucket.remaining === 0 && input.bucket.resetAfterMs !== null ? input.now + input.bucket.resetAfterMs : 0
  const more = input.messages.length >= input.pageSize
  const delay = nextDelay(touched, input.schedule, input.now)
  // Idle places sit on one shared grid of `idleMs` (never later than `idleMs` from now), so they share alarms.
  const dueAt = more ? input.now : delay === input.schedule.idleMs ? Math.floor((input.now + delay) / delay) * delay : input.now + delay
  // A first read only pins the cursor: whatever the channel held before the bridge watched it is history, not news.
  return { state: { ...touched, dueAt, blockedUntil }, messages: cursor === null ? [] : handed }
}

/** A place someone just acted in (a message, an interaction, a bot post): read it soon and at the active rate. */
const touch = (state: PlaceState, schedule: PollSchedule, now: number): PlaceState => ({
  ...state,
  lastActivityAt: now,
  emptyPolls: 0,
  dueAt: Math.min(state.dueAt, now + schedule.activeMs),
})

/** The poller's cadence: which places to read now, when to wake next, and what one read changes. */
export class Cadence {
  static readonly nextDelay = nextDelay
  static readonly duePlaces = duePlaces
  static readonly nextAlarm = nextAlarm
  static readonly applyPage = applyPage
  static readonly touch = touch
}
