import { TextKit } from '@notrecode/runtime-contracts/text'
import type { UsageGrain } from '../usage-contracts.ts'
import { lastDays } from '../usage-coverage.ts'

/**
 * How the Usage page writes its numbers, after dshfiles' Usage page: dollars without cents past $100, compact token
 * counts (11B, 799M, 157K), grouped request counts, milliseconds below a second and seconds above.
 */

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const cents = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const grouped = new Intl.NumberFormat('en-US')

/** `$2,665`, `$17.62`, `$0.03`, `$0.0003`; a cost under a hundredth keeps the digits that show it is not zero. */
const money = (micros: number): string => {
  const value = micros / 1_000_000
  if (value >= 100) return dollars.format(value)
  if (value >= 0.01 || value === 0) return cents.format(value)
  return `$${value.toFixed(4)}`
}

/** `$25.00`, `€18.00`: an amount in the currency its plan is paid in, never converted. */
const priceIn = (amount: number, currency: string): string =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount)

/** `11B`, `2.1B`, `799M`, `157K`, `48`. */
const tokens = (count: number): string => compact.format(count)

/** `49,570`. */
const count = (value: number): string => grouped.format(value)

/** `850 ms`, `1.2 s`, `14 s`; an unknown duration is the en dash every table uses for it. */
const duration = (ms: number | null): string => {
  if (ms === null) return '–'
  if (ms < 1_000) return `${Math.round(ms)} ms`
  return ms < 10_000 ? `${(ms / 1_000).toFixed(1)} s` : `${Math.round(ms / 1_000)} s`
}

/** `512 B`, `1.5 KiB`; a size nobody measured is the en dash, as an unknown duration is. */
const bytes = (value: number | null | undefined): string => (value === null || value === undefined ? '–' : TextKit.bytes(value))

/** `88%`; a share under one percent of something is `<1%`, never a misleading `0%`. */
const percent = (part: number, whole: number): string => {
  if (whole === 0) return '–'
  const share = (part / whole) * 100
  return share > 0 && share < 1 ? '<1%' : `${Math.round(share)}%`
}

/** The change against the previous window: its direction and size, or `null` when the previous window had nothing. */
const delta = (current: number, previous: number): { readonly direction: 'up' | 'down' | 'flat'; readonly text: string } | null => {
  if (previous === 0) return null
  const change = ((current - previous) / previous) * 100
  if (Math.abs(change) < 0.5) return { direction: 'flat', text: '0%' }
  return { direction: change > 0 ? 'up' : 'down', text: `${Math.round(Math.abs(change))}%` }
}

const dayLabel = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const hourLabel = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const monthLabel = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' })
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'narrow' })
const fullDay = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })

/**
 * Each bar's label for its grain: `14:00`, `Nov 2026`, and for days the day of the month, its month named on the first
 * bar and on the 1st (`Nov 29`, `30`, `Dec 1`, `2`), so seven labels fit a phone's chart. Past eight days a chart names
 * only some of its bars, so every day carries its month there: `Feb 24`, never a bare `24` in the middle of a year.
 */
const bucketLabels = (buckets: ReadonlyArray<{ readonly start: number }>, grain: UsageGrain): ReadonlyArray<string> =>
  buckets.map(({ start }, index) => {
    if (grain === 'hour') return hourLabel.format(start)
    if (grain === 'month') return monthLabel.format(start)
    const date = new Date(start)
    const withMonth = grain === 'week' || buckets.length > 8 || index === 0 || date.getDate() === 1
    return withMonth ? dayLabel.format(start) : String(date.getDate())
  })

/** `29 Nov – 5 Dec`: the window, its last day inclusive. */
const windowLabel = (from: number, to: number): string => `${dayLabel.format(from)} – ${dayLabel.format(Math.max(from, to - 1))}`

/** `19 Dec 14:57 – 15:04`, and both days named when the span crosses midnight. */
const spanLabel = (from: number, to: number): string =>
  dayLabel.format(from) === dayLabel.format(to)
    ? `${dayLabel.format(from)} ${hourLabel.format(from)} – ${hourLabel.format(to)}`
    : `${dayLabel.format(from)} ${hourLabel.format(from)} – ${dayLabel.format(to)} ${hourLabel.format(to)}`

/** `24 Nov`, the day in UTC: archived days are UTC days. */
const utcDay = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })

/** What a card says when the oldest calls of the window miss its thread or harness. */
const uncounted = (before: number): string => `Calls before ${utcDay.format(before)} are not counted in this view yet`

const weekdayLabel = (at: number): string => weekday.format(at)

const dayTitle = (at: number): string => fullDay.format(at)

/** `now`, `5m`, `3h`, `2d`: how long ago, as the thread list says it. */
const ago = (at: number, now: number): string => {
  const seconds = Math.max(0, Math.round((now - at) / 1_000))
  if (seconds < 60) return 'now'
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`
  return `${Math.floor(seconds / 86_400)}d`
}

/** A chart's top line: the smallest 1, 2, 2.5 or 5 times a power of ten at or above the largest value. */
const niceMax = (largest: number): number => {
  if (largest <= 0) return 1
  const power = 10 ** Math.floor(Math.log10(largest))
  const step = [1, 2, 2.5, 5, 10].find(candidate => candidate * power >= largest) ?? 10
  return step * power
}

/** How the Usage page writes its numbers, dates and axis tops. */
export class UsageFormat {
  static readonly money = money
  static readonly priceIn = priceIn
  static readonly tokens = tokens
  static readonly count = count
  static readonly duration = duration
  static readonly bytes = bytes
  static readonly percent = percent
  static readonly delta = delta
  static readonly bucketLabels = bucketLabels
  static readonly windowLabel = windowLabel
  static readonly spanLabel = spanLabel
  static readonly utcDay = (at: number) => utcDay.format(at)
  static readonly uncounted = uncounted
  static readonly lastDays = lastDays
  static readonly weekdayLabel = weekdayLabel
  static readonly dayTitle = dayTitle
  static readonly ago = ago
  static readonly niceMax = niceMax
}
