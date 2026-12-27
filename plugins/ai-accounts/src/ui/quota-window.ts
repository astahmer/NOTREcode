import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import type { Account, QuotaWindow } from '../contracts.ts'
import { QuotaSummary } from '../quota-summary.ts'

/**
 * One quota window as dshfiles' `AccountUsageCard` draws it (`usage-overview.tsx`, `status-strip-quota.png`): its label
 * and what is left, a bar of what is left, and its reset. The status bar's account cards and the AI accounts panel draw
 * windows through this one module, so both read "28% left" with the same tones and the same reset words.
 */

type QuotaTone = 'ok' | 'low' | 'critical'

const toneText = {
  ok: css.class({ color: 'fg-muted' }),
  low: css.class({ color: 'warning-ink', fontWeight: 'medium' }),
  critical: css.class({ color: 'danger-ink', fontWeight: 'medium' }),
}

const styles = {
  window: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'baseline',
    columnGap: 1,
    rowGap: 0.25,
    fontVariantNumeric: 'tabular-nums',
  }),
  label: css.class({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '3xs',
    color: 'fg-muted',
    '[data-spent] > &': { color: 'danger-ink', fontWeight: 'medium' },
    phone: { fontSize: '2xs' },
  }),
  left: css.class({
    fontSize: 'xs',
    fontWeight: 'semibold',
    color: 'fg',
    '[data-over] > &': { color: 'fg-muted', fontWeight: 'normal' },
    phone: { fontSize: 'sm' },
  }),
  // The account's own Usage pane: what is left is the headline, the bar a step thicker (dshfiles' usage dashboard).
  leftPane: css.class({ fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'tight' }),
  barPane: css.class({ height: '6px' }),
  reset: css.class({
    gridColumn: '1 / -1',
    fontSize: '3xs',
    color: 'fg-muted',
    '[data-spent] > &': { color: 'danger-ink', fontWeight: 'semibold' },
    phone: { fontSize: '2xs' },
  }),
  resetEnds: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 1 }),
  bar: css.class({ gridColumn: '1 / -1', position: 'relative', height: '4px', borderRadius: 'full', backgroundColor: 'bg-active', overflow: 'hidden' }),
  tick: css.class({ position: 'absolute', insetBlock: 0, width: '2px', backgroundColor: 'fg' }),
  fill: css.class({
    position: 'absolute',
    insetBlock: 0,
    left: 0,
    borderRadius: 'full',
    // dshfiles' quota card: a healthy window is green, so amber and red read as a change of state.
    backgroundColor: 'success',
    '&[data-tone="low"]': { backgroundColor: 'warning-ink' },
    '&[data-tone="critical"]': { backgroundColor: 'danger-ink' },
  }),
  // The list card's windows: one line each, the label, a bar across the card, what is left and when it resets.
  compact: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(48px, 1fr) auto auto',
    alignItems: 'center',
    columnGap: 0.75,
    rowGap: 0.5,
    width: '100%',
    minWidth: 0,
    fontSize: '3xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    phone: { fontSize: '2xs' },
  }),
  compactBar: css.class({ position: 'relative', height: '4px', borderRadius: 'full', backgroundColor: 'bg-active', overflow: 'hidden' }),
  compactLeft: css.class({ fontWeight: 'semibold', color: 'fg', textAlign: 'right' }),
  // A table cell (the AI accounts list): the bar over one line, what is left then its reset, never wrapping.
  cell: css.class({
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    gap: 0.5,
    minWidth: 0,
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  cellLine: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  // No colour of its own: a healthy window takes `cellOk`, the others their tone (one colour class per element).
  cellLeft: css.class({ fontWeight: 'semibold', overflow: 'hidden', textOverflow: 'ellipsis' }),
  cellOk: css.class({ color: 'fg' }),
  cellUsed: css.class({
    flex: '1 1 0',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    color: 'fg-muted',
    fontSize: '3xs',
    phone: { fontSize: '2xs' },
  }),
  cellReset: css.class({ flex: 'none', color: 'fg-muted', fontSize: '3xs', phone: { fontSize: '2xs' } }),
}

/** The bar is what is left, as DSH draws it: a full bar is a fresh window, an empty one a spent window. */
const meter = <M>(
  h: Html.Tags<M>,
  input: { readonly maximum?: number | undefined; readonly left: number; readonly tone: QuotaTone; readonly compact?: boolean; readonly pane?: boolean },
) =>
  h.span
    .class(input.compact === true ? styles.compactBar : styles.bar, input.pane === true ? styles.barPane : '')
    .attr('aria-hidden', 'true')
    .children(
      h.span
        .class(styles.fill)
        .attr('data-tone', input.tone)
        .style({ width: `${input.left}%` }),
      input.maximum !== undefined && h.span.class(styles.tick).style({ left: `clamp(0px, calc(${100 - input.maximum}% - 1px), 100% - 2px)` }),
    )

/** A window's tone, as DSH's QUOTA_TONE: amber at 15% left or less, red once spent; a window that is over is neutral. */
const tone = (window: QuotaWindow, now: number): QuotaTone => {
  if (QuotaSummary.isSpent(window, now)) return 'critical'
  if (QuotaSummary.isOver(window, now)) return 'ok'
  return QuotaSummary.percentLeft(window) <= 15 ? 'low' : 'ok'
}

/** `weekly` → `Weekly`: a provider's own window id reads as a label. */
const labelOf = (window: QuotaWindow) => `${window.label.slice(0, 1).toUpperCase()}${window.label.slice(1)}`

/** A window the provider counts in money (Mistral's API credit): its spend and its limit, in its currency. */
const amountOf = (window: QuotaWindow) =>
  window.used === undefined || window.limit === undefined || window.currency === undefined
    ? undefined
    : { used: window.used, limit: window.limit, currency: window.currency }

/** A window the provider counts in units it does not price (Copilot's monthly allowance): how many of how many. */
const unitsOf = (window: QuotaWindow) =>
  window.used === undefined || window.limit === undefined || window.currency !== undefined ? undefined : { used: window.used, limit: window.limit }

const count = (units: number) => units.toLocaleString('en-US')

const unitsLeft = (units: { readonly used: number; readonly limit: number }) => count(Math.max(0, Math.floor(units.limit - units.used)))

const leftWords = (window: QuotaWindow, now: number) => {
  if (QuotaSummary.isOver(window, now)) return 'Reset'
  if (QuotaSummary.isSpent(window, now)) return '0% left · limit reached'
  const amount = amountOf(window)
  if (amount !== undefined) return `${Math.max(0, amount.limit - amount.used).toFixed(2)} ${amount.currency} left`
  const units = unitsOf(window)
  if (units !== undefined) return `${unitsLeft(units)} left`
  return `${Math.round(QuotaSummary.percentLeft(window))}% left`
}

/** `75% · 5,234 left`: a count of units with the share its bar draws, as a percent window says it under the same bar. */
const unitsHeadline = (window: QuotaWindow, units: { readonly used: number; readonly limit: number }) =>
  `${Math.round(QuotaSummary.percentLeft(window))}% · ${unitsLeft(units)} left`

/** What the account's own Usage tab says is left: the words of `leftWords`, a count of units with its share. */
const headline = (window: QuotaWindow, now: number) => {
  const units = unitsOf(window)
  return units === undefined || QuotaSummary.isOver(window, now) || QuotaSummary.isSpent(window, now) ? leftWords(window, now) : unitsHeadline(window, units)
}

/** `Jan 1`: the day a monthly count starts again, which a countdown in days leaves the reader to work out. */
const resetDay = (resetsAt: number) => new Date(resetsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

const unitsUsed = (units: { readonly used: number; readonly limit: number }) => `${count(Math.ceil(units.used))} of ${count(units.limit)} used`

/** What a counted window spent (`1,766 of 7,000 used`, `12.34 of 50.00 EUR`) and when it resets, each when it is known. */
const resetParts = (window: QuotaWindow, now: number): ReadonlyArray<string> => {
  const amount = amountOf(window)
  const units = unitsOf(window)
  const spend =
    amount !== undefined ? [`${amount.used.toFixed(2)} of ${amount.limit.toFixed(2)} ${amount.currency}`] : units === undefined ? [] : [unitsUsed(units)]
  const reset = QuotaSummary.formatResetShort(window.resetsAt, now)
  if (window.resetsAt === null || reset === null) return spend.length === 0 ? ['Reset time unavailable'] : spend
  const when = QuotaSummary.isOver(window, now)
    ? `Reset ${QuotaSummary.resetClock(window.resetsAt)}`
    : `Resets in ${reset}${units === undefined ? '' : ` · ${resetDay(window.resetsAt)}`}`
  return [...spend, when]
}

/** When it resets, after the window's spend when it is money (dshfiles' caption: "$12.34 of $50.00 · resets in 3d"). */
const resetWords = (window: QuotaWindow, now: number) => resetParts(window, now).join(' · ')

/** How long ago a window reset, `8h 0m ago`; null while it runs or when it names no reset. */
const sinceReset = (window: QuotaWindow, now: number) => {
  if (window.resetsAt === null || !QuotaSummary.isOver(window, now)) return null
  const since = QuotaSummary.formatResetShort(now, window.resetsAt)
  return since === null || since === 'now' ? 'just now' : `${since} ago`
}

/** `4d 9h · Thu 08:00` before the reset, `13h ago · Thu 08:00` after it; null when the provider names no reset. */
const resetWhen = (window: QuotaWindow, now: number) => {
  if (window.resetsAt === null) return null
  const clock = QuotaSummary.resetClock(window.resetsAt)
  return `${sinceReset(window, now) ?? QuotaSummary.formatResetShort(window.resetsAt, now)} · ${clock}`
}

/**
 * `36% left · 4d 9h · Thu 08:00`, or `Reset 13h ago · Thu 08:00` once it passed: what is left and when it resets on one
 * line, for a card that draws a window on two lines (owner 2026-12-17: the reset hid behind a hover).
 */
const denseWords = (window: QuotaWindow, now: number) => {
  const when = resetWhen(window, now)
  if (QuotaSummary.isOver(window, now)) return when === null ? 'Reset' : `Reset ${when}`
  const left = QuotaSummary.isSpent(window, now) ? '0% left' : leftWords(window, now)
  return when === null ? left : `${left} · ${when}`
}

/**
 * One window: label and what is left on a line, the bar, then its reset with the exact time on hover. `dense` (the
 * status bar's cards) puts the countdown beside what is left, so a window takes two lines instead of three.
 */
const maximumFor = (window: QuotaWindow, maximums: Account['maximums']) =>
  window.kind === 'weekly' || window.kind === 'session' || window.kind === 'monthly' ? maximums?.[window.kind] : undefined

const row = <M>(
  h: Html.Tags<M>,
  input: { readonly maximums?: Account['maximums']; readonly window: QuotaWindow; readonly now: number; readonly pane?: boolean; readonly dense?: boolean },
) => {
  const window = input.window
  const maximum = maximumFor(window, input.maximums)
  const over = QuotaSummary.isOver(window, input.now)
  const spent = QuotaSummary.isSpent(window, input.now)
  const windowTone = tone(window, input.now)
  // A window whose reset passed reads nothing until the next reading: its old numbers are a period that is over.
  return h.div
    .key(window.id)
    .class(styles.window)
    .attr('data-account-window', window.id)
    .attr('data-over', over ? '' : undefined)
    .attr('data-spent', spent ? '' : undefined)
    .children(
      h.span.class(styles.label).children(labelOf(window), maximum === undefined ? '' : ` · Up to ${maximum}%`),
      h.span
        .class(styles.left, input.pane === true ? styles.leftPane : '', windowTone === 'ok' ? '' : toneText[windowTone])
        .attr('data-tip', input.dense === true && window.resetsAt !== null ? `Resets ${TextKit.timestamp({ at: window.resetsAt })}` : undefined)
        .children(input.dense === true ? denseWords(window, input.now) : headline(window, input.now)),
      meter(h, { maximum, left: over ? 0 : QuotaSummary.percentLeft(window), tone: windowTone, pane: input.pane === true }),
      ...(input.dense === true
        ? []
        : [
            h.span
              .class(styles.reset)
              .attr('data-tip', window.resetsAt === null ? undefined : TextKit.timestamp({ at: window.resetsAt }))
              // A count of units has two answers under its bar: what is used at one end, when it resets at the other.
              .children(
                ...(unitsOf(window) === undefined
                  ? [resetWords(window, input.now)]
                  : [h.span.class(styles.resetEnds).children(...resetParts(window, input.now).map(part => h.span.key(part).children(part)))]),
              ),
          ]),
    )
}

/** A row that is not a window (extra usage): its label, its amount and, when a share is known, its bar. */
const amountRow = <M>(h: Html.Tags<M>, input: { readonly label: string; readonly amount: string; readonly used: number | null; readonly part: string }) =>
  h.div
    .class(styles.window)
    .attr('data-part', input.part)
    .children(
      h.span.class(styles.label).children(input.label),
      h.span.class(styles.left).children(input.amount),
      ...(input.used === null ? [] : [meter(h, { left: input.used, tone: input.used >= 100 ? 'critical' : 'ok' })]),
    )

/**
 * Every window of an account, a line each, for a list card (dshfiles' cards show Session and Weekly together): nothing
 * when no window was read, so an unknown quota draws no empty bar.
 */
const compact = <M>(
  h: Html.Tags<M>,
  input: { readonly maximums?: Account['maximums']; readonly windows: ReadonlyArray<QuotaWindow>; readonly now: number },
) => {
  if (input.windows.length === 0) return null
  return h.div
    .class(styles.compact)
    .attr('data-part', 'account-quota')
    .children(
      ...input.windows.flatMap(window => {
        const maximum = maximumFor(window, input.maximums)
        const over = QuotaSummary.isOver(window, input.now)
        const spent = QuotaSummary.isSpent(window, input.now)
        const windowTone = tone(window, input.now)
        const reset = QuotaSummary.formatResetShort(window.resetsAt, input.now)
        return [
          h.span.key(`${window.id}-label`).children(labelOf(window), maximum === undefined ? '' : ` · Up to ${maximum}%`),
          meter(h, { maximum, left: over ? 0 : QuotaSummary.percentLeft(window), tone: windowTone, compact: true }),
          h.span
            .key(`${window.id}-left`)
            .class(styles.compactLeft, windowTone === 'ok' ? '' : toneText[windowTone])
            .children(spent ? 'Limit reached' : leftWords(window, input.now)),
          h.span.key(`${window.id}-reset`).children(reset === null || over ? '' : reset),
        ]
      }),
    )
}

/** What a table cell says is left: `74%`, `Spent`, `6.13 EUR`, `75% · 5,234 left`, or `Reset` for a window that is over. */
const shortLeft = (window: QuotaWindow, now: number) => {
  if (QuotaSummary.isOver(window, now)) return 'Reset'
  if (QuotaSummary.isSpent(window, now)) return 'Spent'
  const amount = amountOf(window)
  if (amount !== undefined) return `${Math.max(0, amount.limit - amount.used).toFixed(2)} ${amount.currency}`
  const units = unitsOf(window)
  if (units !== undefined) return unitsHeadline(window, units)
  return `${Math.round(QuotaSummary.percentLeft(window))}%`
}

/** A table cell's reset: how long ago for a window that is over, else the countdown, and for a count of units its day (`7d 21h · Jan 1`), which a month hides. */
const shortReset = (window: QuotaWindow, now: number) => {
  if (QuotaSummary.isOver(window, now)) return sinceReset(window, now)
  if (window.resetsAt === null) return null
  const countdown = QuotaSummary.formatResetShort(window.resetsAt, now)
  return unitsOf(window) === undefined ? countdown : `${countdown} · ${resetDay(window.resetsAt)}`
}

/**
 * One window as a cell of the accounts list (a column per window, Datadog's status cells): the bar of what is left,
 * then what is left and the countdown on one line; the reset's day and time on hover, the window's name in the label.
 * A count of units also says how many of how many are used, and that part is the one cut when the column is narrow.
 */
const cell = <M>(h: Html.Tags<M>, input: { readonly maximums?: Account['maximums']; readonly window: QuotaWindow; readonly now: number }) => {
  const window = input.window
  const over = QuotaSummary.isOver(window, input.now)
  const windowTone = tone(window, input.now)
  const maximum = maximumFor(window, input.maximums)
  const reset = shortReset(window, input.now)
  const units = over ? undefined : unitsOf(window)
  return h.div
    .class(styles.cell)
    .attr('data-account-window', window.id)
    .attr('data-spent', QuotaSummary.isSpent(window, input.now) ? '' : undefined)
    .attr('aria-label', `${labelOf(window)}: ${leftWords(window, input.now)}, ${resetWords(window, input.now)}`)
    .attr('data-tip', window.resetsAt === null ? undefined : `${labelOf(window)} · resets ${TextKit.timestamp({ at: window.resetsAt })}`)
    .children(
      meter(h, { maximum, left: over ? 0 : QuotaSummary.percentLeft(window), tone: windowTone, compact: true }),
      h.span
        .class(styles.cellLine)
        .attr('aria-hidden', 'true')
        .children(
          h.span.class(styles.cellLeft, windowTone === 'ok' ? styles.cellOk : toneText[windowTone]).children(shortLeft(window, input.now)),
          ...(units === undefined ? [] : [h.span.class(styles.cellUsed).children(unitsUsed(units))]),
          ...(maximum !== undefined
            ? [h.span.class(styles.cellReset).children(`Up to ${maximum}%`)]
            : reset === null
              ? []
              : [h.span.class(styles.cellReset).children(reset)]),
        ),
    )
}

/** DSH's last refresh: "Updated just now · 06/12/2026 02:08:04", the age then the short date and the clock to the second. */
const updated = (input: { readonly checkedAt: number | null; readonly now: number }) =>
  input.checkedAt === null
    ? 'Not read yet'
    : `Updated ${TextKit.age({ now: input.now, at: input.checkedAt, style: 'detail' })} · ${new Date(input.checkedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' })}`

export class QuotaWindowView {
  static readonly announcement = <M>(h: Html.Tags<M>, reset: Account['announcement'], now: number) => {
    if (!reset || reset.at <= now || reset.kind === 'forecast') return []
    const time = new Date(reset.at).toLocaleString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      ...(reset.at - now >= 86400000 ? { month: 'short', day: 'numeric' } : {}),
    })
    const label = reset.kind === 'regular' ? 'Reset announced, by ' : 'Banked credit announced, by '
    const stale = reset.missed > 0 || reset.validUntil <= now
    return [
      h.a
        .class(styles.label)
        .attr('href', 'https://codex-resets.com/')
        .attr('rel', 'noopener noreferrer')
        .attr('target', '_blank')
        .attr('data-tip', 'Unofficial · codex-resets.com · Plan coverage unknown')
        .children(label + time + (stale ? ' · Last known' : '') + ' ↗'),
    ]
  }
  static readonly updated = updated
  static readonly toneText = toneText
  static readonly meter = meter
  static readonly tone = tone
  static readonly row = row
  static readonly amountRow = amountRow
  static readonly compact = compact
  static readonly cell = cell
  static readonly labelOf = labelOf
  static readonly unitsOf = unitsOf
}
