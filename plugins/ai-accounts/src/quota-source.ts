import { Kernel } from '@notrecode/kernel/kernel-service'
import { type SourceEvent, SourceFailed } from '@notrecode/triggers/contracts'
import { triggerSource } from '@notrecode/triggers/source'
import { Clock, Duration, Effect, Option, Record, Schema, Stream } from 'effect'
import { type AccountView, accountsList, type Quota } from './contracts.ts'

/** Where an account stands, as far as a trigger cares: under its line, out of plan, or fine. */
const Level = Schema.Literals(['ok', 'low', 'exhausted'])
type Level = typeof Level.Type

/** What fires: crossing the line, running out, or coming back. */
type Crossing = 'low' | 'exhausted' | 'recovered'

const QuotaConfig = Schema.Struct({
  account: Schema.optionalKey(Schema.String).annotate({ description: 'One account id, as `notre accounts list` prints it; default every account.' }),
  belowPercent: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))).annotate({ description: 'Default 10.' }),
  everyMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3_600_000 }))).annotate({ description: 'Default 300000.' }),
})

/** Epoch milliseconds, as a reading records it. */
const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * What one account's last reading left behind: where it stood, and the evidence a recovery has to beat. A cursor written
 * before these timestamps existed carries only the level, so it recovers on the first later reading that is known.
 */
const Held = Schema.Struct({
  level: Level,
  /** The `checkedAt` of the reading behind `level`. */
  checkedAt: Schema.optionalKey(Millis),
  /** The agent CLI refusal's own horizon at that reading, when it named one. Nothing resumes on this clock alone. */
  exhaustedUntil: Schema.optionalKey(Millis),
  /** `resetsAt` of the spent windows still running at that reading: a recovery must be read after they reset. */
  windows: Schema.optionalKey(Schema.Array(Millis)),
})
type Held = typeof Held.Type

interface Track {
  readonly level: Level
  readonly checkedAt: number | null
  readonly exhaustedUntil: number | null
  readonly windows: ReadonlyArray<number>
}

const CursorShape = Schema.Struct({ levels: Schema.Record(Schema.String, Schema.Union([Level, Held])) })
const decodeCursor = Schema.decodeUnknownOption(CursorShape)

const trackOf = (held: Level | Held): Track =>
  typeof held === 'string'
    ? { level: held, checkedAt: null, exhaustedUntil: null, windows: [] }
    : { level: held.level, checkedAt: held.checkedAt ?? null, exhaustedUntil: held.exhaustedUntil ?? null, windows: held.windows ?? [] }

/** `Held` while it is assembled: the same fields, writable, so a field the reading did not name stays absent. */
type HeldEntry = { -readonly [K in keyof Held]: Held[K] }

/** A track as the cursor stores it, without the fields the reading did not name. */
const heldOf = (track: Track): Held => {
  const held: HeldEntry = { level: track.level }
  if (track.checkedAt !== null) held.checkedAt = track.checkedAt
  if (track.exhaustedUntil !== null) held.exhaustedUntil = track.exhaustedUntil
  if (track.windows.length > 0) held.windows = [...track.windows]
  return held
}

const checkpoint = (tracks: Record.ReadonlyRecord<string, Track>): SourceEvent => ({
  key: null,
  subject: null,
  summary: '',
  data: null,
  cursor: { levels: Record.map(tracks, heldOf) },
  checkpoint: true,
})

/**
 * The level a reading shows, or null when it says nothing: `accounts.list` already evaluated the refusal's horizon, so a
 * agent CLI refusal holds the account even though the quota itself is unknown. A failed or unread quota (`unknown`, a null
 * remaining) is not evidence of anything, least of all that the plan is back.
 */
const levelOf = (quota: Quota, belowPercent: number): Level | null => {
  if (quota.exhausted) return 'exhausted'
  if (quota.state !== 'known' || quota.remainingPercent === null) return null
  return quota.remainingPercent < belowPercent ? 'low' : 'ok'
}

/** What a level change is worth an event, or null: entering `low` or `exhausted`, or leaving either for `ok`. */
const crossing = (previous: Level | undefined, next: Level): Crossing | null => {
  if (next === 'low' && previous !== 'low') return 'low'
  if (next === 'exhausted' && previous !== 'exhausted') return 'exhausted'
  if (next === 'ok' && (previous === 'low' || previous === 'exhausted')) return 'recovered'
  return null
}

const fired = (accountId: string, quota: Quota, event: Crossing, levels: Record.ReadonlyRecord<string, Track>): SourceEvent => ({
  key: `quota:${accountId}:${event}:${quota.checkedAt}`,
  subject: `account:${accountId}`,
  summary: `${accountId} quota ${event}${quota.remainingPercent === null ? '' : ` (${quota.remainingPercent}% left)`}`,
  data: { account: accountId, event, remainingPercent: quota.remainingPercent, exhaustedUntil: quota.exhaustedUntil },
  cursor: { levels: Record.map(levels, heldOf) },
})

/** What a reading leaves for the next poll: its level, its timestamp, and the spent windows that can still reset under it. */
const trackOfReading = (quota: Quota, level: Level): Track => ({
  level,
  checkedAt: quota.checkedAt,
  exhaustedUntil: quota.exhaustedUntil,
  windows:
    level === 'exhausted'
      ? quota.windows.flatMap(window => (window.usedPercent >= 100 && window.resetsAt !== null && window.resetsAt > quota.checkedAt ? [window.resetsAt] : []))
      : [],
})

/**
 * Whether a later reading is fresh positive evidence: known, with headroom left, read after the reading that held the
 * account and after every spent window that has reset since. An expired cool-down is not a recovery on its own.
 */
const confirmed = (quota: Quota, held: Track, now: number): boolean => {
  if (quota.state !== 'known' || quota.remainingPercent === null || quota.remainingPercent <= 0) return false
  // A level recorded before the timestamps were tracked has nothing to be stale against: the first known reading recovers.
  if (held.checkedAt === null) return true
  if (quota.checkedAt <= held.checkedAt) return false
  return held.windows.every(reset => reset > now || quota.checkedAt > reset)
}

/**
 * The level of every account a reading covers, and what it crossed. A reading that says nothing leaves the account where
 * it stood, so a passed cool-down, an unread quota and a failed read all keep the last exhausted checkpoint.
 */
const observed = (views: ReadonlyArray<AccountView>, previous: Record.ReadonlyRecord<string, Track>, belowPercent: number, now: number) => {
  const tracks = { ...previous }
  const crossed: Array<{ readonly account: string; readonly quota: Quota; readonly event: Crossing }> = []
  for (const view of views) {
    const quota = view.quota
    if (quota === null) continue
    const level = levelOf(quota, belowPercent)
    if (level === null) continue
    const account = view.account.id
    const last = previous[account]
    if (level === 'exhausted') {
      if (last === undefined || last.level !== 'exhausted') crossed.push({ account, quota, event: 'exhausted' })
      // A stale exhaustion does not overwrite the newer evidence a recovery is measured against.
      if (last?.checkedAt == null || quota.checkedAt >= last.checkedAt) tracks[account] = trackOfReading(quota, 'exhausted')
      continue
    }
    if (last?.level === 'exhausted' && !confirmed(quota, last, now)) continue
    const event = crossing(last?.level, level)
    tracks[account] = trackOfReading(quota, level)
    if (event !== null) crossed.push({ account, quota, event })
  }
  return { levels: tracks, events: crossed.map(({ account, quota, event }) => fired(account, quota, event, tracks)) }
}

const failed = (error: { readonly _tag: string }) =>
  new SourceFailed({
    type: 'accounts.quota',
    message: error._tag,
    hint: 'The quota source reads accounts.list; check that the ai-accounts plugin is loaded and `notre accounts list` answers.',
  })

/**
 * `accounts.quota`: an account crossed a quota line, read from the quota the accounts plugin last recorded. It never
 * calls `accounts.quota` or `accounts.refresh` (they run the provider's CLI and may spend a request): the reading comes
 * from whatever last probed the account. The first poll only records where every account stands, so a trigger created
 * on an already-spent plan does not fire for a crossing that happened before it existed. A recovery is only reported on
 * a later known reading that confirms headroom: neither a timer running out nor a read that failed admits the account.
 */
export const accountQuotaSource = triggerSource({
  type: 'accounts.quota',
  description:
    'An AI account crossed a quota line: low (remaining below belowPercent), exhausted, or recovered. Reads the recorded quota of accounts.list; never runs a CLI.',
  config: QuotaConfig,
  describe: config => ({
    summary: `${config.account ?? 'every account'}: quota below ${config.belowPercent ?? 10}%, exhausted, or recovered`,
  }),
  events: (config, context) => {
    const belowPercent = config.belowPercent ?? 10
    const everyMs = config.everyMs ?? 300_000
    // `levels: null` is the first poll of this run: it records where every account stands and fires nothing.
    const start = {
      levels: Option.getOrNull(Option.map(decodeCursor(context.cursor), cursor => Record.map(cursor.levels, trackOf))),
    }
    return Stream.paginate(start, state =>
      Effect.gen(function* () {
        if (state.levels !== null) yield* Effect.sleep(Duration.millis(everyMs))
        const kernel = yield* Kernel
        const listed = yield* Effect.mapError(kernel.invoke(accountsList, {}), failed)
        const views = config.account === undefined ? listed : listed.filter(view => view.account.id === config.account)
        const now = yield* Clock.currentTimeMillis

        if (state.levels === null) {
          const { levels } = observed(views, {}, belowPercent, now)
          return [[checkpoint(levels)], Option.some({ levels })] as const
        }
        const { levels, events } = observed(views, state.levels, belowPercent, now)
        // A poll that crossed nothing still moves the cursor, so a restart compares against what was last seen.
        return [events.length === 0 ? [checkpoint(levels)] : events, Option.some({ levels })] as const
      }),
    )
  },
})
