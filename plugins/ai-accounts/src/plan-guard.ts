import { Match } from 'effect'
import type { Quota, QuotaWindow } from './contracts.ts'

/**
 * Keeps an account inside its plan when nobody allowed extra usage. A provider with extra usage on does not refuse a turn
 * once a window is full: it bills it, silently. So the account has to stop before the window is full, and a reading only
 * proves that for as long as the window could not have filled since.
 */

const planKinds: ReadonlySet<QuotaWindow['kind']> = new Set(['session', 'weekly', 'monthly'])
const minute = 60_000

/**
 * How fast a window can fill, in points a minute. Measured on this project's own reading history (December 2026, gaps of 1 to
 * 5 minutes, several agents on one login): session p99 1.05 over 1943 readings, weekly p99 0.2 over 2338.
 */
const growthPerMinute = (window: QuotaWindow) => (window.kind === 'session' ? 1 : 0.2)

/** Above this a reading proves room for `nearlyFullProof` at most, however slowly its window fills. */
const nearlyFullPercent = 80
const nearlyFullProof = 15 * minute

type Known = Pick<Quota, 'windows' | 'extraUsage' | 'checkedAt' | 'fullReadAt' | 'billedUntil'>

type PlanVerdict =
  | { readonly _tag: 'clear' }
  /** The reading itself says these windows are full, or as good as: `until` is the last of their resets, when one is named. */
  | { readonly _tag: 'full'; readonly until: number | null; readonly labels: ReadonlyArray<string> }
  /** The provider billed extra usage on this login: whatever the windows show, it stays out until then. */
  | { readonly _tag: 'billed'; readonly until: number }
  /** The reading left room, but these windows could have filled since it was taken. */
  | { readonly _tag: 'old'; readonly labels: ReadonlyArray<string>; readonly readAt: number }

const clear: PlanVerdict = { _tag: 'clear' }

/**
 * The model a turn runs on; null when nobody can say. Left out, the question is about the account and not about a turn: a
 * model's own week says nothing there.
 */
type TurnModel = string | null | undefined

/** Names that leave the choice to the CLI, so they say as little as no name. */
const unnamedModels: ReadonlySet<string> = new Set(['default', 'best'])

/** The model families a `model` window is for (`Weekly · Opus` → `opus`); none when the provider only says "model". */
const familiesOf = (window: QuotaWindow) =>
  (window.label.split('·').at(-1) ?? '')
    .toLowerCase()
    .split(/[^a-z]+/u)
    .filter(word => word !== '' && word !== 'claude' && word !== 'model')

/**
 * Whether a turn on `model` spends this model's own week, which the provider bills past just like a plan window. What
 * cannot be told apart counts as yes: a turn on a model nobody named, or a window whose model the provider did not name.
 */
const spends = (window: QuotaWindow, model: TurnModel) => {
  if (window.kind !== 'model' || model === undefined) return false
  const families = familiesOf(window)
  return model === null || unnamedModels.has(model) || families.length === 0 || families.some(family => model.toLowerCase().includes(family))
}

/** The windows that bind: the plan's own, and for a turn its model's week. A window that names lanes is a provider credit, not a plan. */
const windowsOf = (quota: Pick<Quota, 'windows'>, model?: TurnModel) =>
  quota.windows.filter(window => (planKinds.has(window.kind) || spends(window, model)) && (window.gates?.length ?? 0) === 0)

/** Whether a full window would be billed although nobody allowed it. An extra-usage switch nobody could read is not one that is on. */
const applies = (account: { readonly allowExtraUsage: boolean }, quota: Pick<Quota, 'extraUsage'>) =>
  !account.allowExtraUsage && quota.extraUsage?.enabled === true

/** When every plan window of a reading was last read together: a turn's own report names only the one that binds. */
const readAt = (quota: Pick<Quota, 'checkedAt' | 'fullReadAt'>) => quota.fullReadAt ?? quota.checkedAt

/** Until when the reading proves that a window is not full. A period that ended since counts from zero. */
const fullAt = (window: QuotaWindow, taken: number, now: number, stopBefore: number) => {
  const over = window.resetsAt !== null && window.resetsAt <= now
  const [from, used] = over && window.resetsAt !== null ? [Math.max(window.resetsAt, taken), 0] : [taken, window.usedPercent]
  const filled = from + (Math.max(0, 100 - stopBefore - used) / growthPerMinute(window)) * minute
  return used > nearlyFullPercent ? Math.min(filled, from + nearlyFullProof) : filled
}

const verdict = (input: {
  readonly account: { readonly allowExtraUsage: boolean }
  readonly quota: Known
  readonly now: number
  readonly stopBefore: number
  readonly model?: TurnModel
}): PlanVerdict => {
  const { account, quota, now, stopBefore } = input
  if (!applies(account, quota)) return clear
  if (quota.billedUntil !== undefined && quota.billedUntil > now) return { _tag: 'billed', until: quota.billedUntil }
  const windows = windowsOf(quota, input.model)
  const full = windows.filter(window => (window.resetsAt === null || window.resetsAt > now) && window.usedPercent + stopBefore >= 100)
  if (full.length > 0) {
    const resets = full.flatMap(window => (window.resetsAt === null ? [] : [window.resetsAt]))
    return { _tag: 'full', until: resets.length === 0 ? null : Math.max(...resets), labels: full.map(window => window.label) }
  }
  const taken = readAt(quota)
  const old = windows.filter(window => fullAt(window, taken, now, stopBefore) <= now)
  return old.length === 0 ? clear : { _tag: 'old', labels: old.map(window => window.label), readAt: taken }
}

/** When the reading stops proving room: the next read has to land before it. Null while the guard has nothing to say. */
const provesUntil = (input: {
  readonly account: { readonly allowExtraUsage: boolean }
  readonly quota: Known
  readonly now: number
  readonly stopBefore: number
}): number | null => {
  const windows = applies(input.account, input.quota) ? windowsOf(input.quota) : []
  return windows.length === 0 ? null : Math.min(...windows.map(window => fullAt(window, readAt(input.quota), input.now, input.stopBefore)))
}

/** How long a session lasts when the reading does not say. */
const sessionLength = 5 * 60 * minute

/**
 * Until when an account stays out because its login is being billed: the provider says so, or its billed amount grew since
 * the reading before. That lasts until its shortest plan window starts over, also when a later reading shows room again:
 * the amount only tells what is already paid. A reading older than that window says nothing about the current one.
 */
const billedUntil = (input: {
  readonly account: { readonly allowExtraUsage: boolean }
  readonly before: Known | null
  readonly reading: Pick<Quota, 'windows' | 'extraUsage'>
  /** The CLI said this login's turn is being billed. */
  readonly saidBilled?: boolean
  readonly now: number
  /** How long an account stays out when no window names its reset. */
  readonly cooldown: number
}): number | undefined => {
  const { account, before, reading, now } = input
  if (!applies(account, reading)) return undefined
  const kept = before?.billedUntil !== undefined && before.billedUntil > now ? before.billedUntil : undefined
  const shortest = windowsOf(reading).toSorted((left, right) => (left.windowMinutes ?? Infinity) - (right.windowMinutes ?? Infinity))[0]
  const length = shortest === undefined || shortest.windowMinutes === null ? sessionLength : shortest.windowMinutes * minute
  const was = before?.extraUsage ?? null
  const is = reading.extraUsage
  const grew =
    before !== null &&
    was !== null &&
    is !== null &&
    was.used !== null &&
    is.used !== null &&
    was.currency === is.currency &&
    is.used > was.used &&
    now - readAt(before) <= length
  if (!grew && input.saidBilled !== true) return kept
  const reset = shortest?.resetsAt ?? null
  return Math.max(kept ?? 0, reset !== null && reset > now ? reset : now + input.cooldown)
}

/** Why routing skips the account, in one line that says what the owner decided. */
const reason = (found: Exclude<PlanVerdict, { readonly _tag: 'clear' }>, now: number) =>
  Match.valueTags(found, {
    full: ({ labels }) => `${labels.join(', ')}; extra usage is off for this account, so it stops before the provider bills it`,
    billed: () => 'the provider billed extra usage on this login, from here or from another app; extra usage is off for this account, so it stops',
    old: ({ labels, readAt: taken }) =>
      `${labels.join(', ')} last read ${Math.round((now - taken) / minute)} min ago and could be full by now; extra usage is off for this account, so it waits for a new reading`,
  })

export class PlanGuard {
  static readonly applies = applies
  static readonly readAt = readAt
  static readonly verdict = verdict
  static readonly billedUntil = billedUntil
  static readonly provesUntil = provesUntil
  static readonly reason = reason
}
