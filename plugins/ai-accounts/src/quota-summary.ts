import type { QuotaWindow } from './contracts.ts'
import { QuotaLanes } from './quota-lanes.ts'

/**
 * What the status bar says about one account, ported from DSH's `UsageOverviewModel` (`@dshfiles/ai-accounts`,
 * `usage-overview-model.ts`): the window that limits the account, what is left of it, when it resets and the tone.
 */

/** DSH's `LOW_QUOTA_PERCENT`: 15% left or less reads as low. */
const lowPercent = 15

/** What is left of a window, unrounded: the meter's width. */
const percentLeft = (window: QuotaWindow) => Math.max(0, Math.min(100, 100 - window.usedPercent))

/**
 * A window whose reset already passed: the reading describes a period that is over, so it says nothing about now until
 * the next reading (a 6-day-old Codex reading drew "limit reached · resetting now", owner round 35).
 */
const isOver = (window: QuotaWindow, now: number) => window.resetsAt !== null && window.resetsAt <= now

/** A running window whose rounded percent left is 0: requests fail until it resets. */
const isSpent = (window: QuotaWindow, now: number) => !isOver(window, now) && Math.round(percentLeft(window)) <= 0

const resetOrder = (resetsAt: number | null) => resetsAt ?? Number.POSITIVE_INFINITY

/**
 * The window that limits an account (DSH's `bindingWindow`). Among spent windows, the one that resets last, since the
 * account stays blocked until then; otherwise the lowest percent left, the sooner reset breaking a tie. A model's own
 * allowance (`kind: 'model'`, a weekly Opus window) never blocks the account, so it counts only when it is all there is.
 * A window whose reset passed never binds.
 *
 * A spent window binds only once every lane a reading names is spent: while another lane has room, the chip draws that
 * one (a Mistral account whose API credit is gone shows what is left of its Vibe & Studio allowance, not that lane's 0%).
 */
const bindingWindow = (windows: ReadonlyArray<QuotaWindow>, now: number): QuotaWindow | undefined => {
  const running = windows.filter(window => !isOver(window, now))
  const plan = running.filter(window => window.kind !== 'model')
  const candidates = plan.length === 0 ? running : plan
  const spent = candidates.filter(window => isSpent(window, now))
  const free = candidates.filter(window => !isSpent(window, now))
  // Every lane spent, or nothing left that a spend is measured against (`other` windows report a spend, they never block).
  if (spent.length > 0 && (free.length === 0 || QuotaLanes.spentEverywhere({ windows }, now)))
    return spent.toSorted((left, right) => resetOrder(right.resetsAt) - resetOrder(left.resetsAt))[0]
  return free.toSorted((left, right) => percentLeft(left) - percentLeft(right) || resetOrder(left.resetsAt) - resetOrder(right.resetsAt))[0]
}

/** DSH's `formatResetShort`: "4d 12h", "1h 11m", "9m", "now", or null without a known reset. */
const formatResetShort = (resetsAt: number | null, now: number): string | null => {
  if (resetsAt === null) return null
  const remaining = resetsAt - now
  if (remaining <= 0) return 'now'
  const minutes = Math.floor(remaining / 60_000)
  const days = Math.floor(minutes / 1_440)
  if (days > 0) return `${days}d ${Math.floor((minutes % 1_440) / 60)}h`
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
  return `${Math.max(1, minutes)}m`
}

/** The local weekday and 24-hour clock of a reset: "Thu 03:00". */
const resetClock = (resetsAt: number) => {
  const date = new Date(resetsAt)
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  return `${date.toLocaleDateString(undefined, { weekday: 'short' })} ${clock}`
}

/** One window in the hover card (DSH's `windowTooltipLine`): "Weekly limit: 51% left · resets in 1d 21h · Thu 03:00". */
const windowLine = (window: QuotaWindow, now: number) => {
  if (window.resetsAt !== null && isOver(window, now)) return `${window.label}: reset ${resetClock(window.resetsAt)}`
  const left = isSpent(window, now) ? 'limit reached' : `${Math.round(percentLeft(window))}% left`
  const short = formatResetShort(window.resetsAt, now)
  if (short === null || window.resetsAt === null) return `${window.label}: ${left}`
  return `${window.label}: ${left} · resets in ${short} · ${resetClock(window.resetsAt)}`
}

type QuotaTone = 'ok' | 'low' | 'critical'

interface AccountQuota {
  readonly windows: ReadonlyArray<QuotaWindow>
  readonly enabled: boolean
  /** The recorded quota says routing skips the account until a reset. */
  readonly exhausted: boolean
  /** The last status check says the account is signed out. */
  readonly signedOut: boolean
}

interface QuotaSegment {
  readonly window: QuotaWindow | undefined
  /**
   * DSH's `segmentWords`: "51%", "limit", "off", "sign in", `?` when no window was read (unknown, never absent), or
   * nothing when every window read has reset since.
   */
  readonly words: string
  /** DSH's `segmentReset`: the binding window's compact reset, null when off, unread, unknown or due now. */
  readonly reset: string | null
  /** Neutral while healthy, low at 15% left or less, critical once the limit is reached; an account that is off is neutral. */
  readonly tone: QuotaTone
  /** The meter's width in percent: what is left, 0 for an account that is off. */
  readonly fill: number
  /**
   * Whether the chip draws a meter at all. Without a known percentage — off, unreported, unknown or not signed in — the
   * chip draws the account's mark and its word alone: an empty bar read as a spent account.
   */
  readonly metered: boolean
}

/** The word of an account whose quota nobody read: unknown, so a mark, never a blank that reads as fine. */
const unread = '?'

/** One account's status-bar segment: the words, the reset, the tone and the meter, as DSH's strip draws them. */
const quotaSegment = (account: AccountQuota, now: number): QuotaSegment => {
  const window = bindingWindow(account.windows, now)
  if (!account.enabled) return { window, words: 'off', reset: null, tone: 'ok', fill: 0, metered: false }
  if (window === undefined) {
    const words = account.signedOut ? 'sign in' : account.windows.length === 0 ? unread : ''
    return { window, words, reset: null, tone: 'ok', fill: 0, metered: false }
  }
  const short = formatResetShort(window.resetsAt, now)
  const reset = short === 'now' ? null : short
  const left = percentLeft(window)
  // `limit` claims the whole account is out, so it reads only once every lane the reading names is spent: a Mistral
  // account whose API credit is gone and whose Vibe allowance is whole reads `0%` for that lane, not `limit` for both.
  const wide = account.exhausted || QuotaLanes.spentEverywhere({ windows: account.windows }, now)
  if (wide) return { window, words: 'limit', reset, tone: 'critical', fill: left, metered: true }
  return { window, words: `${Math.round(left)}%`, reset, tone: left <= lowPercent ? 'low' : 'ok', fill: left, metered: true }
}

/** A chip as the bar laid it out: the width it takes on its one line. */
interface ChipWidth {
  readonly width: number
}

/**
 * How many chips fit one line of `room`, with `gap` between them and room kept for the "+N" chip that names the rest: a
 * status bar with 16 accounts folded the chips past this count instead of wrapping onto a second line (the thread
 * header's phone fit, `header-measures.ts` (threads)).
 */
const chipsThatFit = (options: {
  readonly chips: ReadonlyArray<ChipWidth>
  readonly room: number
  readonly gap: number
  /** The width the "+N" chip takes when it is drawn, once a chip is left out. */
  readonly overflow: number
}): number => {
  let used = 0
  for (const [index, chip] of options.chips.entries()) {
    const next = used + (index > 0 ? options.gap : 0) + chip.width
    const folds = index + 1 < options.chips.length
    if (next + (folds ? options.gap + options.overflow : 0) > options.room + 0.5) return index
    used = next
  }
  return options.chips.length
}

/**
 * Whether the bar can say something about an account's quota: a percentage, "limit", the "off" a person set, or the
 * "sign in" of an account that needs action. An account that reads nothing — nothing read yet, a CLI that reports no usage,
 * or a reading whose windows all reset since — is not known, so the bar leaves it out unless the person asks for every
 * account (`ai-accounts.statusBar`).
 */
const hasKnownQuota = (account: AccountQuota, now: number) => {
  const words = quotaSegment(account, now).words
  return words !== '' && words !== unread
}

/** The status bar's quota words, one namespace for the chip, its hover card and the account cards. */
export class QuotaSummary {
  static readonly percentLeft = percentLeft
  static readonly isSpent = isSpent
  static readonly isOver = isOver
  static readonly resetClock = resetClock
  static readonly bindingWindow = bindingWindow
  static readonly formatResetShort = formatResetShort
  static readonly windowLine = windowLine
  static readonly segment = quotaSegment
  static readonly hasKnownQuota = hasKnownQuota
  static readonly chipsThatFit = chipsThatFit
}
